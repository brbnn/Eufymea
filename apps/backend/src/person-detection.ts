import path from "node:path";
import { APP_MODELS_DIR } from "./app-paths.js";

export const PERSON_PRIMARY_MODEL = "onnx-community/rtdetr_v2_r18vd-ONNX";
export const PERSON_CONFIRMATION_MODEL = "Xenova/detr-resnet-50";
export const PERSON_MODEL = `${PERSON_PRIMARY_MODEL} + ${PERSON_CONFIRMATION_MODEL} (q8 consensus)`;
export const PERSON_CONFIDENCE_THRESHOLD = 0.85;
export const PERSON_EVENT_MATCH_WINDOW_MS = 30_000;

export type PersonStatus = "unknown" | "human" | "not_human";
export type PersonSource = "camera_metadata" | "eufy_push" | "local_model" | null;

export interface PersonEvidence {
  status: PersonStatus;
  source: PersonSource;
  confidence: number | null;
  checked_at: string | null;
  model: string | null;
}

export interface ObjectDetection {
  label: string;
  score: number;
  box?: unknown;
}

export interface PersonEvent {
  event_time?: number | string | null;
  file_path?: string | null;
}

export interface PersonPushMessage extends PersonEvent {
  device_sn?: string;
  event_type?: number;
}

export interface ConfirmedPersonEvent extends PersonEvent {
  evidence: PersonEvidence;
}

export interface MatchableRecording {
  record_id: number;
  start_time: string;
}

export type DetectionPipeline = (
  imagePath: string,
  options?: { threshold?: number },
) => Promise<ObjectDetection[]>;

export type DetectionPipelineLoader = () => Promise<DetectionPipeline>;

function maximumPersonConfidence(detections: ObjectDetection[]): number {
  return detections
    .filter((item) => item.label.trim().toLowerCase() === "person")
    .reduce((highest, item) => Math.max(highest, item.score), 0);
}

export function unknownPersonEvidence(): PersonEvidence {
  return {
    status: "unknown",
    source: null,
    confidence: null,
    checked_at: null,
    model: null,
  };
}

export function evidenceFromDetections(
  detections: ObjectDetection[],
  checkedAt = new Date(),
): PersonEvidence {
  const personConfidence = maximumPersonConfidence(detections);

  return {
    status: personConfidence >= PERSON_CONFIDENCE_THRESHOLD ? "human" : "not_human",
    source: "local_model",
    confidence: personConfidence,
    checked_at: checkedAt.toISOString(),
    model: PERSON_MODEL,
  };
}

export function isCameraPersonTag(detectionTypes: number[], triggerType: number): boolean {
  return detectionTypes.includes(4) || triggerType === 4;
}

export function evidenceFromCameraMetadata(
  detectionTypes: number[],
  triggerType: number,
  checkedAt = new Date(),
): PersonEvidence {
  if (!isCameraPersonTag(detectionTypes, triggerType)) return unknownPersonEvidence();
  return {
    status: "human",
    source: "camera_metadata",
    confidence: 1,
    checked_at: checkedAt.toISOString(),
    model: null,
  };
}

const SOURCE_PRIORITY: Record<Exclude<PersonSource, null>, number> = {
  local_model: 1,
  camera_metadata: 2,
  eufy_push: 3,
};

export function choosePersonEvidence(
  current: PersonEvidence,
  candidate: PersonEvidence,
): PersonEvidence {
  const currentPriority = current.source === null ? 0 : SOURCE_PRIORITY[current.source];
  const candidatePriority = candidate.source === null ? 0 : SOURCE_PRIORITY[candidate.source];
  return candidatePriority >= currentPriority ? candidate : current;
}

function eventTimeMs(value: PersonEvent["event_time"]): number | null {
  if (value === null || value === undefined) return null;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
}

export function personEventFromPushMessage(
  message: PersonPushMessage,
  targetDeviceId: string,
): ConfirmedPersonEvent | null {
  if (message.device_sn !== targetDeviceId || message.event_type !== 3102) return null;
  const timestamp = eventTimeMs(message.event_time);
  if (timestamp === null) return null;
  return {
    event_time: timestamp,
    file_path: message.file_path ?? null,
    evidence: {
      status: "human",
      source: "eufy_push",
      confidence: 1,
      checked_at: new Date(timestamp).toISOString(),
      model: null,
    },
  };
}

export function recordIdFromPath(filePath: PersonEvent["file_path"]): number | null {
  if (!filePath) return null;
  const match = path.basename(filePath).match(/^(\d+)/);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

export function findRecordingForPersonEvent<T extends MatchableRecording>(
  recordings: T[],
  event: PersonEvent,
): T | null {
  const pathRecordId = recordIdFromPath(event.file_path);
  if (pathRecordId !== null) {
    const exact = recordings.find((recording) => recording.record_id === pathRecordId);
    if (exact) return exact;
  }

  const timestamp = eventTimeMs(event.event_time);
  if (timestamp === null) return null;

  let closest: T | null = null;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const recording of recordings) {
    const recordingTime = Date.parse(recording.start_time);
    if (!Number.isFinite(recordingTime)) continue;
    // Pushes arrive at or after the triggering recording. Never borrow a
    // future clip's timestamp, because dense motion bursts can be seconds apart.
    const distance = timestamp - recordingTime;
    if (distance < 0) continue;
    if (distance < closestDistance) {
      closest = recording;
      closestDistance = distance;
    }
  }
  return closestDistance <= PERSON_EVENT_MATCH_WINDOW_MS ? closest : null;
}

export function createConsensusPipeline(
  primary: DetectionPipeline,
  confirmationLoader: DetectionPipelineLoader,
): DetectionPipeline {
  let confirmationPromise: Promise<DetectionPipeline> | null = null;
  return async (imagePath, options) => {
    const primaryDetections = await primary(imagePath, options);
    const primaryConfidence = maximumPersonConfidence(primaryDetections);
    if (primaryConfidence < PERSON_CONFIDENCE_THRESHOLD) return primaryDetections;

    confirmationPromise ??= confirmationLoader().catch((error) => {
      confirmationPromise = null;
      throw error;
    });
    const confirmation = await confirmationPromise;
    const confirmationDetections = await confirmation(imagePath, options);
    const confirmationConfidence = maximumPersonConfidence(confirmationDetections);
    return [{
      label: "person",
      score: Math.min(primaryConfidence, confirmationConfidence),
    }];
  };
}

async function transformerPipeline(model: string): Promise<DetectionPipeline> {
  const transformers = await import("@huggingface/transformers");
  transformers.env.cacheDir = APP_MODELS_DIR;
  transformers.env.allowRemoteModels = true;
  const detector = await transformers.pipeline("object-detection", model, { dtype: "q8" });
  return async (imagePath, options) => {
    const output = await detector(imagePath, options);
    return output as ObjectDetection[];
  };
}

async function loadDefaultPipeline(): Promise<DetectionPipeline> {
  const primary = await transformerPipeline(PERSON_PRIMARY_MODEL);
  return createConsensusPipeline(primary, () => transformerPipeline(PERSON_CONFIRMATION_MODEL));
}

export class LocalPersonDetector {
  private pipelinePromise: Promise<DetectionPipeline> | null = null;

  constructor(private readonly loader: DetectionPipelineLoader = loadDefaultPipeline) {}

  async classify(imagePath: string): Promise<PersonEvidence> {
    this.pipelinePromise ??= this.loader().catch((error) => {
      this.pipelinePromise = null;
      throw error;
    });
    const detector = await this.pipelinePromise;
    const detections = await detector(imagePath, { threshold: 0.1 });
    return evidenceFromDetections(detections);
  }
}
