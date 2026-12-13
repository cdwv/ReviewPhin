export interface AvailableModel {
  readonly id: string;
  readonly name: string;
  readonly supportedReasoningEfforts: readonly string[];
  readonly defaultReasoningEffort: string | null;
  readonly supportsVision: boolean;
}
