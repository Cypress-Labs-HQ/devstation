/**
 * devstationd entry point. launchd runs this at login (plist from `@devstation/ingest`
 * `renderLaunchAgent`). On start it listens on 127.0.0.1 and runs the stack supervisor's first
 * check (which starts the Compose stack when it is not running and the wanted state is up), then
 * starts the jobs; the supervisor checks again every 30 s.
 */
import { errorFields } from "@devstation/contracts";
import { isLaunchAgentProcess } from "@devstation/ingest";
import { UI_DIST_DIR } from "@devstation/ui";
import { stateDir } from "./config.ts";
import { jsonLogger, startDaemon, type RunningDaemon, type StartOptions } from "./daemon.ts";

/** Runs the daemon until SIGTERM/SIGINT. `extra` is for test harnesses that run it as a child process. */
export async function main(extra: Partial<StartOptions> = {}): Promise<RunningDaemon> {
  const log = extra.log ?? jsonLogger();
  try {
    // Under the LaunchAgent (KeepAlive) a clean exit is a restart; anywhere else the daemon never exits on request.
    const supervisor = {
      supervised: isLaunchAgentProcess(process.env, process.ppid),
      restart: () => {
        shutdown("restart");
      },
    };
    const d = await startDaemon({ stateDir: stateDir(), log, uiDir: UI_DIST_DIR, stack: { run: true }, supervisor, ...extra });
    function shutdown(sig: string): void {
      log.info("devstationd stopping", { signal: sig });
      void d.stop().then(() => process.exit(0));
    }
    process.on("SIGTERM", () => {
      shutdown("SIGTERM");
    });
    process.on("SIGINT", () => {
      shutdown("SIGINT");
    });
    return d;
  } catch (err) {
    log.error("devstationd failed to start", { ...errorFields(err) });
    process.exit(1);
  }
}

if (import.meta.main) await main();
