import assert from "node:assert/strict";
import test from "node:test";
import {
  ErrorCode,
  FlowBranch,
  QuestionKind,
  defineDecisionFlow,
  type ChoiceQuestion,
  type SchemaAdapter,
} from "@voidal-ubiety/urim";

const input: SchemaAdapter<unknown> = {
  parse: (value) => ({ ok: true, value }),
  toJSONSchema: () => ({ type: "object" }),
};
const spec = {
  contract: "flow.compile",
  input,
  tiers: [{ provider: "fake-systemone", model: "fixture" }],
};

function question(id: string): ChoiceQuestion<"left" | "right"> {
  return {
    id,
    kind: QuestionKind.Choice,
    instructions: "Choose an option",
    options: [
      { id: "left", description: "Left" },
      { id: "right", description: "Right" },
    ],
  };
}

test("packs a shared choice once and snapshots the requested evidence", () => {
  const shared = new FlowBranch({ question: question("shared"), cases: { left: "manual", right: "done" } });
  const start = new FlowBranch<"left" | "right", string>({
    question: question("start"),
    cases: { left: shared, right: shared },
  });
  const required = ["shared"];
  const flow = defineDecisionFlow({
    ...spec,
    start,
    requiredNativeConfidence: required,
  });
  required[0] = "start";
  assert.deepEqual(flow.packedQuestionIds, ["start", "shared"]);
  assert.deepEqual(flow.requiredNativeConfidence, ["shared"]);
  assert.throws(
    () =>
      defineDecisionFlow({
        ...spec,
        start,
        requiredNativeConfidence: ["unknown"],
      }),
    { type: ErrorCode.InvalidDefinition },
  );
});
