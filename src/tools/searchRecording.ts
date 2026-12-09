import { z } from "zod";
import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResponse, okResponse, ScreencastError } from "../utils/errors.js";
import { READ_ONLY, looseOutput } from "../utils/toolSpec.js";
import { requireFfmpeg } from "../utils/ffmpeg.js";
import { homeRoot, subdir } from "../utils/paths.js";
import { grabInlineImages, clampInlineCount, MAX_INLINE_IMAGES } from "../utils/images.js";
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  fingerprintFile,
  findIndex,
  keyframeTime,
  listLibraryIndexes,
  readIndexCached,
  sameFingerprint,
  searchIndex,
  searchLibrary,
} from "../utils/recordingIndex.js";
import { resolveSessionMedia } from "../utils/sessionSource.js";

/** Thumbnail width: enough to recognise the screen, cheap in tokens. */
const THUMB_WIDTH = 480;

const inputSchema = {
  input: z.string().optional().describe("Recording path."),
  sessionId: z.string().optional().describe("Or a stopped session id."),
  query: z.string().min(1).describe("Text; tolerates OCR misreads."),
  regex: z.boolean().optional().describe("query is a regex."),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional().describe(`Max hits (default ${DEFAULT_SEARCH_LIMIT}).`),
  images: z.number().int().min(0).max(MAX_INLINE_IMAGES).optional().describe("Thumbnails of the top N hits (default 0)."),
};

export function register(server: McpServer): void {
  server.registerTool(
    "search_recording",
    {
      title: "Search Recording",
      description:
        "Search an index_recording timeline (screen text, events, markers, transcript): timecoded hits, " +
        "best first, secrets masked. No frames unless asked. No input: search all indexes.",
      inputSchema,
      outputSchema: looseOutput({ total: z.number(), hits: z.array(z.unknown()) }),
      annotations: READ_ONLY,
    },
    async (args, extra) => {
      try {
        if (args.input === undefined && args.sessionId === undefined) {
          if ((args.images ?? 0) > 0) {
            throw new ScreencastError("images needs one recording.", "Pass input or sessionId, or search the library with images: 0.");
          }
          const entries = listLibraryIndexes(homeRoot()).flatMap((indexPath) => {
            // A scan keeps the cache it finds rather than cycling it (#497).
            const index = readIndexCached(indexPath, { evict: false });
            return index ? [{ indexPath, index }] : [];
          });
          const res = searchLibrary(entries, args.query, { regex: args.regex === true, limit: args.limit });
          const recordings = res.recordings.map((r) => ({ ...r, ...(existsSync(r.video) ? {} : { missing: true }) }));
          return okResponse({
            query: args.query,
            searched: res.searched,
            total: res.total,
            hits: res.hits,
            recordings,
            ...(res.searched === 0 ? { note: "No indexed recordings under SCREENCAST_HOME; run index_recording first." } : {}),
          });
        }
        const source = await resolveSessionMedia(args);
        const fingerprint = fingerprintFile(source.path);
        const indexPath = findIndex(source.path, subdir("edits"), fingerprint);
        const index = indexPath ? readIndexCached(indexPath) : null;
        if (!indexPath || !index) {
          throw new ScreencastError(`No index for ${source.path}.`, "Run index_recording on it first.");
        }
        const stale = !sameFingerprint(index.fingerprint, fingerprint);
        const { hits, total } = searchIndex(index, args.query, {
          regex: args.regex === true,
          limit: args.limit,
          video: source.path,
          fingerprint,
        });

        const want = Math.min(clampInlineCount(args.images ?? 0), hits.length);
        let images: Awaited<ReturnType<typeof grabInlineImages>> = [];
        if (want > 0) {
          requireFfmpeg();
          const times = hits.slice(0, want).map((hit) => (hit.t === hit.start ? keyframeTime(hit) : hit.t));
          images = await grabInlineImages(source.path, times, THUMB_WIDTH, extra.signal);
        }
        return okResponse(
          {
            indexPath,
            query: args.query,
            total,
            hits,
            ...(total > hits.length ? { more: total - hits.length } : {}),
            ...(index.ocr ? {} : { note: "The index has no screen text (OCR was unavailable when it was built)." }),
            ...(stale ? { stale: true, warning: "The recording changed since it was indexed; run index_recording again." } : {}),
          },
          images,
        );
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
