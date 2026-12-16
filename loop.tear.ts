// A loop ticks only when idle, one loop per session, and session execution
// events clear the active flag.
import { mock } from "bun:test";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(value: T): T => value },
}));
const loopModule = await import("./loop.ts");

type Act =
  | { op: "add"; id: string; session: string }
  | { op: "tick"; id: string }
  | { op: "event"; type: "succeeded" | "failed" | "interrupted"; session: string }
  | { op: "remove"; id: string };
type Reply = { ok: boolean; result?: boolean | string; error?: string };
interface Loop { id: string; sessionID: string; prompt: string; active: boolean; lastStatus?: string }
interface Snap { loops: Loop[]; prompts: number }
interface State { loops: Loop[] }

const loopHost = host<{ store: Map<string, unknown>; prompts: any[] }, Act, Reply, Snap>({
  open() {
    const store = new Map<string, unknown>();
    const prompts: any[] = [];
    const ctx: any = {
      storage: {
        get: async (key: string) => {
          await Promise.resolve();
          const value = store.get(key);
          return Array.isArray(value) ? structuredClone(value) : value;
        },
        set: async (key: string, value: unknown) => {
          await Promise.resolve();
          store.set(key, structuredClone(value));
        },
      },
      session: {
        prompt: async (input: any) => {
          await Promise.resolve();
          prompts.push(input);
        },
      },
    } as any;
    (store as any).ctx = ctx;
    return { store, prompts } as any;
  },
  async act(app, action) {
    const ctx = (app.store as any).ctx;
    try {
      if (action.op === "add") {
        const loop = {
          id: action.id,
          sessionID: action.session,
          prompt: `prompt-${action.id}`,
          intervalMs: 1000,
          interval: "1s",
          active: false,
        };
        return { ok: true, result: await loopModule.addLoop(ctx, loop) };
      }
      if (action.op === "tick") return { ok: true, result: await loopModule.tickLoop(ctx, action.id) };
      if (action.op === "remove") return { ok: true, result: await loopModule.removeLoop(ctx, action.id) };
      const types = {
        succeeded: "session.execution.succeeded",
        failed: "session.execution.failed",
        interrupted: "session.execution.interrupted",
      } as const;
      await loopModule.handleEvent(ctx, { type: types[action.type], data: { sessionID: action.session } });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  },
  observe(app) {
    const loops = (app.store.get("loops") as Loop[] | undefined) ?? [];
    return { loops: structuredClone(loops), prompts: app.prompts.length };
  },
});

export default test<Act, State, { loop: typeof loopHost }>({
  id: "loop-cadence-state",
  description: "loop add, skip, event reset, and removal",
  maxSteps: 12,
  hosts: { loop: loopHost },
  state: () => ({ loops: [] }),
  choices(w) {
    return [
      choice<Act>({ op: "add", id: "l1", session: "ses_1" }, 2),
      choice<Act>({ op: "add", id: "l2", session: "ses_2" }),
      choice<Act>({ op: "tick", id: "l1" }, 2),
      choice<Act>({ op: "tick", id: "l2" }),
      choice<Act>({ op: "event", type: "succeeded", session: "ses_1" }, 2),
      choice<Act>({ op: "event", type: "failed", session: "ses_1" }),
      choice<Act>({ op: "event", type: "interrupted", session: "ses_2" }),
      choice<Act>({ op: "remove", id: "l1" }),
    ];
  },
  act(w, a) {
    w.hosts.loop.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as Reply;
    assert(r.ok, "loop-action-ok", r.error ?? "");
    if (sent.action.op === "add") {
      const exists = w.state.loops.some((loop) => loop.sessionID === sent.action.session);
      assert(r.result === !exists, "single-loop-per-session", `add returned ${r.result}, exists=${exists}`);
      if (!exists) w.state.loops.push({ id: sent.action.id, sessionID: sent.action.session, prompt: `prompt-${sent.action.id}`, intervalMs: 1000, interval: "1s", active: false });
    } else if (sent.action.op === "tick") {
      const loop = w.state.loops.find((entry) => entry.id === sent.action.id);
      const expected = loop && !loop.active ? "started" : "skipped";
      assert(r.result === expected, "tick-state", `got ${r.result}, expected ${expected}`);
      if (expected === "started" && loop) loop.active = true;
      if (loop && loop.active && r.result === "skipped") loop.lastStatus = "skipped";
    } else if (sent.action.op === "event") {
      for (const loop of w.state.loops) {
        if (loop.sessionID !== sent.action.session || !loop.active) continue;
        loop.active = false;
        loop.lastStatus = sent.action.type === "failed" ? "failed" : sent.action.type === "interrupted" ? "skipped" : "completed";
      }
    } else if (sent.action.op === "remove") {
      const index = w.state.loops.findIndex((entry) => entry.id === sent.action.id);
      assert(r.result === (index !== -1), "remove-result", `got ${r.result}`);
      if (index !== -1) w.state.loops.splice(index, 1);
    }
  },
  check(w) {
    assert(
      JSON.stringify(w.snapshots.loop.loops) === JSON.stringify(w.state.loops),
      "loops-match",
      `snapshot=${JSON.stringify(w.snapshots.loop.loops)} state=${JSON.stringify(w.state.loops)}`,
    );
  },
});
