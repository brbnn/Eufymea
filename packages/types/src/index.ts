export type CameraStatus = "online" | "offline";

export interface Camera {
  id: string;
  model: string;
  name: string;
  status: CameraStatus;
}

export interface Recording {
  id: string;
  camera_id: string;
  start_time_utc: string;
  end_time_utc: string;
  duration_sec: number;
  has_thumbnail: boolean;
  thumbnail_path: string | null;
  remote_ref: string;
}

export type DownloadStatus = "queued" | "running" | "completed" | "failed" | "canceled";
export type DownloadPhase = "connecting" | "waiting" | "requesting" | "receiving" | "converting" | "verifying" | "stopping";
export type DetectionFilter = "all" | "camera" | "laptop";
export type VerificationMethod = "none" | "size_match" | "checksum" | "media_decode";
export type VerificationResult = "unknown" | "passed" | "failed";

export interface DownloadJob {
  id: string;
  recording_id: string;
  detection: DetectionFilter;
  target_path: string;
  status: DownloadStatus;
  phase?: DownloadPhase;
  bytes_total: number | null;
  bytes_done: number;
  verification_method: VerificationMethod;
  verification_result: VerificationResult;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface Settings {
  download_path: string;
  max_parallel_downloads: number;
  timezone: string;
}

export interface AuthState {
  status: "anonymous" | "challenge_required" | "authenticated";
  challenge_id?: string;
  challenge_type?: string;
}
