export interface ShutdownTask {
  name: string;
  run(): void | Promise<void>;
}

/** Runs all cleanup steps in order, reporting each failure and continuing. */
export async function runShutdownTasks(
  tasks: readonly ShutdownTask[],
  reportError: (taskName: string, error: unknown) => void,
): Promise<void> {
  for (const task of tasks) {
    try {
      await task.run();
    } catch (error) {
      try {
        reportError(task.name, error);
      } catch {
        // A diagnostic callback must never prevent later cleanup.
      }
    }
  }
}
