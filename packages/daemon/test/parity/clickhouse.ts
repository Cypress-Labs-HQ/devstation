/**
 * A throwaway ClickHouse for int tests: the pinned image under the stack's own server and users
 * config, on a free port, migrated to the latest schema, removed by `stop()`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { IMAGES } from "@devstation/contracts";
import { CLICKHOUSE, MIGRATIONS_DIR, clickhouseServerXml, clickhouseUsersXml, execFileRunner, httpChClient, isPortFree, loadMigrations, migrate, type ChClient, type ClickHouseSecrets } from "@devstation/ingest";

export interface ThrowawayClickHouse {
  url: string;
  secrets: ClickHouseSecrets;
  /** The writer (the daemon's user). */
  writer: ChClient;
  stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const { port: p } = srv.address() as AddressInfo;
        srv.close(() => {
          resolve(p);
        });
      });
    });
    if (await isPortFree(port)) return port;
  }
}

const docker = (args: string[]): Promise<{ stdout: string }> => execFileRunner("docker", args);
const secret = (): string => crypto.randomBytes(18).toString("base64url");

export async function startClickHouse(label: string): Promise<ThrowawayClickHouse> {
  const name = `ds-${label}-${crypto.randomBytes(4).toString("hex")}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ds-${label}-`));
  const secrets = { writer_password: secret(), agent_ro_password: secret(), collector_password: secret() };
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const stop = async (): Promise<void> => {
    await docker(["rm", "-f", "-v", name]).catch(() => undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  try {
    fs.writeFileSync(path.join(tmp, "server.xml"), clickhouseServerXml());
    fs.writeFileSync(path.join(tmp, "users.xml"), clickhouseUsersXml(secrets));
    await docker(["create", "--name", name, "-p", `127.0.0.1:${port}:${CLICKHOUSE.http}`, "--memory", "2g", "--cpus", "2", "-e", "CLICKHOUSE_SKIP_USER_SETUP=1", IMAGES.clickhouse]);
    await docker(["cp", path.join(tmp, "server.xml"), `${name}:${CLICKHOUSE.serverConfigPath}`]);
    await docker(["cp", path.join(tmp, "users.xml"), `${name}:${CLICKHOUSE.usersConfigPath}`]);
    await docker(["start", name]);
    const writer = httpChClient({ url, user: CLICKHOUSE.users.writer, password: secrets.writer_password });
    for (let i = 0; ; i++) {
      try {
        await writer.ping();
        await writer.query("SELECT 1");
        break;
      } catch (err) {
        if (i > 120) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await migrate(writer, loadMigrations(MIGRATIONS_DIR), new Date());
    return { url, secrets, writer, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
