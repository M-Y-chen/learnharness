import { DICTATION_MAX_PCM_BYTES, DICTATION_SAMPLE_RATE, type DictationEngineId } from "./dictation.ts";

/** The on-device model families served by the managed speech-model API. */
export const LOCAL_STT_FAMILIES = ["parakeet", "sensevoice"] as const;
export type LocalSttFamily = (typeof LOCAL_STT_FAMILIES)[number];
export const DEFAULT_LOCAL_STT_FAMILY: LocalSttFamily = "parakeet";
export function isLocalSttFamily(value: unknown): value is LocalSttFamily {
	return value === "parakeet" || value === "sensevoice";
}
/** The managed local model a dictation engine runs; cloud/custom engines
 * return null. */
export function localSttFamilyForEngine(engine: DictationEngineId): LocalSttFamily | null {
	return engine === "parakeet" || engine === "sensevoice" ? engine : null;
}

/** Managed model state; independent of the selected dictation engine. */
export type LocalSttModelState =
	| { state: "missing"; totalBytes: number; error?: string }
	| { state: "downloading"; receivedBytes: number; totalBytes: number }
	| { state: "ready"; totalBytes: number };

export interface LocalSttStatus {
	model: LocalSttModelState & { id: string; label: string };
}

export const LOCAL_STT_SAMPLE_RATE = DICTATION_SAMPLE_RATE;
export const LOCAL_STT_MAX_BYTES = DICTATION_MAX_PCM_BYTES;
export const LOCAL_STT_MAX_SECONDS = LOCAL_STT_MAX_BYTES / (2 * LOCAL_STT_SAMPLE_RATE);
