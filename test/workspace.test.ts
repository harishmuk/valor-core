import { describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadWorkspace } from "../src/workspace/load.js";
import { copyWorkspace } from "./helpers.js";

describe("workspace and layers", () => {
  it("loads the stack lowest first with the workspace last", () => {
    const { ws, issues } = loadWorkspace(copyWorkspace());
    expect(issues).toEqual([]);
    expect(ws.layers.map((l) => l.name)).toEqual(["base", "layer", "workspace"]);
  });

  it("merges an override over the lower play instead of forking it", () => {
    const { ws } = loadWorkspace(copyWorkspace());
    const p = ws.plays.get("write-note")!;
    expect(p.front.version).toBe(2);
    const step = p.front.steps[0];
    expect(step.kind).toBe("agent");
    if (step.kind !== "agent") return;
    expect(step.checks.map((c) => c.id)).toEqual(["length", "no-shouting"]);
    expect(step.brief).toContain("Write a short note");
    expect(p.body).toContain("Overrides from layer");
    expect(p.dirs.length).toBe(2);
  });

  it("nearest layer wins for skills", () => {
    const { ws } = loadWorkspace(copyWorkspace());
    expect(ws.skills.get("write-note")!.description).toContain("layer version");
  });

  it("refuses malformed files with reasons", () => {
    const root = copyWorkspace();
    mkdirSync(join(root, "goals", "bad"), { recursive: true });
    writeFileSync(join(root, "goals", "bad", "GOAL.md"), "---\nid: bad\ntitle: x\nowner: nobody\n---\n");
    writeFileSync(join(root, "agents", "broken.yaml"), "id: broken\nname: B\n");
    const { issues } = loadWorkspace(root);
    expect(issues.some((i) => i.file.endsWith("GOAL.md") && i.message.includes("done_when"))).toBe(true);
    expect(issues.some((i) => i.file.endsWith("broken.yaml"))).toBe(true);
  });

  it("checks cross references", () => {
    const root = copyWorkspace();
    writeFileSync(join(root, "listeners", "x.yaml"), "id: x\nsource: inbox\ndedupe_key: k\naction: { kind: start_play, play: nope, goal: sample }\n");
    const { issues } = loadWorkspace(root);
    expect(issues.some((i) => i.message.includes('unknown play "nope"'))).toBe(true);
  });
});
