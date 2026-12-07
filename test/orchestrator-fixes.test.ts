import { describe, expect, it } from "vitest";
import { restrictToPullRequest } from "../src/github/diff.js";
import { formatInlineComment } from "../src/github/publish.js";
import { diffOf, file, finding } from "./helpers.js";

describe("restrictToPullRequest", () => {
  it("drops files and lines that came from merging the base branch", () => {
    const delta = diffOf(file("src/a.ts", [10, 11, 50]), file("src/from-main.ts", [1, 2]));
    const full = diffOf(file("src/a.ts", [10, 11, 12]));
    const out = restrictToPullRequest(delta, full);
    expect(out.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect([...(out.files[0]?.commentableLines ?? [])]).toEqual([10, 11]);
    expect([...(out.files[0]?.addedLines ?? [])]).toEqual([10, 11]);
  });

  it("drops a file whose delta lines are all outside the PR diff", () => {
    const out = restrictToPullRequest(diffOf(file("a.ts", [99])), diffOf(file("a.ts", [1])));
    expect(out.files).toEqual([]);
  });
});

describe("mention sanitizing", () => {
  it("neutralizes @mentions in prose but keeps decorators in suggestions", () => {
    const body = formatInlineComment(
      finding({
        title: "ping @octocat and @org/team",
        failure_scenario: "email a@b.com is fine",
        suggestion: "@Injectable()\nclass X {}",
      }),
      "en",
    );
    expect(body).not.toMatch(/(^|[^\w`])@octocat/);
    expect(body).not.toMatch(/(^|[^\w`])@org\/team/);
    expect(body).toContain("a@b.com");
    expect(body).toContain("@Injectable()");
  });
});

describe("strict tool schemas", () => {
  it("send no keywords that strict tool use rejects", async () => {
    const { createTools, FindingCollector, TriageCollector } = await import(
      "../src/agent/tools.js"
    );
    const tools = createTools({
      workspace: ".",
      diff: diffOf(file("a.ts", [1])),
      collector: new FindingCollector(3),
      toolFindings: [
        {
          id: "x",
          tool: "t",
          ruleId: "R-1",
          level: "warning",
          location: { path: "a.ts", startLine: 1 },
          message: "m",
          related: [],
        },
      ],
      triage: new TriageCollector(),
    });
    expect(tools).toHaveLength(6);
    for (const tool of tools) {
      const schema = JSON.stringify((tool as { input_schema: unknown }).input_schema);
      expect(schema).not.toMatch(/"(minLength|maxLength|minimum|maximum)"/);
      expect((tool as { strict?: boolean }).strict).toBe(true);
    }
  });
});
