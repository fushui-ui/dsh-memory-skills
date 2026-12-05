import { preflightTask } from './policy.mjs';

/** Copies synthetic, carrier-verified steps; no claim of actual model learning quality. */
export class MockSkillReviewer {
  async review(task) {
    const snapshot = structuredClone(task);
    if (!preflightTask(snapshot).ok) throw new Error('MOCK_TASK_REJECTED');
    return {
      name: snapshot.name, description: snapshot.description, workflowKey: snapshot.workflowKey,
      steps: snapshot.steps.map((step) => ({ sourceStepId: step.id, instruction: step.instruction })),
    };
  }
}
