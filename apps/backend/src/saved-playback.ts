import type { RequestHandler } from "express";

interface SavedRecording { downloaded_path: string | null; start_time: string; has_person: boolean }

export function savedPlayback(lookup: (id: number) => Promise<SavedRecording | null>): RequestHandler {
  return async (req, res, next) => {
    try {
      const id = Number(req.params.recordId);
      const rec = Number.isSafeInteger(id) && id > 0 ? await lookup(id) : null;
      if (!rec?.downloaded_path) {
        res.status(404).json({ error: "not_downloaded", message: "Fetch this recording into the app first." });
        return;
      }
      if (req.query.download === "1") {
        const stamp = rec.start_time.replace(/[:T]/g, "-").slice(0, 19);
        res.attachment(`eufy_${stamp}${rec.has_person ? "_person" : ""}.mp4`);
      }
      // Express handles suffix ranges, past-EOF end offsets, HEAD and disconnects.
      res.set("Cache-Control", "private, no-store").type("video/mp4")
        .sendFile(rec.downloaded_path, { acceptRanges: true, cacheControl: false }, (error) => {
          if (!error) return;
          if (req.aborted || res.destroyed) return;
          if (!res.headersSent && (error as NodeJS.ErrnoException).code === "ENOENT") {
            res.removeHeader("Content-Disposition");
            res.status(404).type("application/json").json({ error: "file_missing", message: "The saved MP4 is no longer in its library folder." });
            return;
          }
          next(error);
        });
    } catch (error) { next(error); }
  };
}
