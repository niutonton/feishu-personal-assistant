/** Browser-side provider contracts; adapters must honor abort and close signals. */
export interface Transcript {
  /** Stable ASCII UUID identifying a finalized utterance across retries. */
  id: string;
  text: string;
  final: boolean;
}
export interface TaskStatus {
  voiceSessionId: string;
  taskSessionId: string;
  generation: number;
  running: boolean;
  queued: number;
  steering: number;
  lastEvent: null | { type: string; seq: number; time: number; outcome?: string; tool?: string };
}
export type DialogueDecision =
  | { action: 'reply' | 'status'; reply: string }
  | { action: 'stop-output' }
  | { action: 'start' | 'steer' | 'queue'; text: string; reply: string }
  | { action: 'cancel'; reply: string };
export interface DialogueProvider {
  /** Must persist any model-visible conversation in its own session log. */
  decide(input: { text: string; status: TaskStatus; signal: AbortSignal }): Promise<DialogueDecision>;
}
export interface AudioConnection {
  /** Resolves on completed playback; abort must stop generation and playback. */
  speak(text: string, options: { signal: AbortSignal; epoch: number }): Promise<void>;
  /** Synchronously clears buffered audio and invalidates late audio frames. */
  stopPlayback(): void;
  /** Stops microphone capture and playback and awaits resource teardown. */
  close(): Promise<void>;
}
export interface AudioProvider {
  /** May request microphone access only after a user gesture. */
  connect(callbacks: {
    onSpeechStart(): void;
    onTranscript(value: Transcript): void;
    onError(error: Error): void;
  }): Promise<AudioConnection>;
}
