/**
 * MCP tool descriptions (docs/plans/clickhouse.md section 5, "Descriptions say which query to use"):
 * each ends with a routing line, and together they stay within a byte budget. The budget is a ratchet
 * at the total M9 reached (2,829 bytes for the seven tools, down from 3,001 before M9's routing lines).
 * Lower it when the descriptions shrink; never raise it.
 */
import { describe, expect, it } from "vitest";
import { MCP_TOOLS } from "../src/index.ts";

const DESCRIPTION_BYTES_MAX = 2_829;

const names = Object.keys(MCP_TOOLS);
const lastSentence = (d: string): string => d.trim().split(/(?<=[.;])\s+(?=[A-Z])/).at(-1) ?? "";

describe("MCP tool descriptions", () => {
  it(`total at most ${DESCRIPTION_BYTES_MAX} bytes (the total M9 reached, a ratchet)`, () => {
    const total = Object.values(MCP_TOOLS).reduce((n, t) => n + Buffer.byteLength(t.description), 0);
    expect(total).toBeLessThanOrEqual(DESCRIPTION_BYTES_MAX);
  });

  it.each(names)("%s ends with a routing line naming where else to go", (name) => {
    const d = MCP_TOOLS[name as keyof typeof MCP_TOOLS].description;
    const line = lastSentence(d);
    expect(line).toMatch(/→/);
    const others = names.filter((n) => n !== name);
    expect(others.some((n) => line.includes(n)) || line.includes("the other tools")).toBe(true);
  });
});
