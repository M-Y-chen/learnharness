import type { PluginBackendContext } from "learnharness-plugin-api";
import { definition, instructions, practiceInstructions, problemDefinition, readTests } from "./contract.ts";
import { runTests } from "./runner.ts";
import { translator } from "./i18n.ts";

export function activate(ctx: PluginBackendContext): () => void {
  const t = translator(ctx);
  const unregisterQuestion = ctx.registerQuestionType({
    ...definition,
    label: t("Coding question"),
    gradeAnswer(context) {
      if (typeof context.answer !== "string") throw new Error(t("Coding answers must be strings."));
      return runTests({
        dataDirectory: ctx.dataDirectory,
        questionId: context.questionId,
        answer: context.answer,
        tests: readTests(context.input.payload, t),
        signal: context.signal,
        t,
      });
    },
  });
  const unregisterProblem = ctx.registerProblemType({
    ...problemDefinition,
    label: t("Coding problem"),
    processSubmission(context) {
      if (typeof context.submission !== "string") throw new Error(t("Coding submissions must be strings."));
      return runTests({
        dataDirectory: ctx.dataDirectory,
        questionId: context.problemId,
        answer: context.submission,
        tests: readTests(context.input.payload, t),
        signal: context.signal,
        t,
      });
    },
  });
  const unregisterPracticeInstructions = ctx.registerInstructions({ agents: ["practice"], text: practiceInstructions });
  const unregisterInstructions = ctx.registerInstructions({ agents: ["teacher"], text: instructions });
  return () => {
    unregisterInstructions();
    unregisterPracticeInstructions();
    unregisterProblem();
    unregisterQuestion();
  };
}
