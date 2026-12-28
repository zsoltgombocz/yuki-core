import { createHash } from 'node:crypto';
import type { Clock } from '@yuki/kernel';
import type { Db } from './db.js';

/** Picture types the owner may attach to a content item. */
export const CONTENT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
/** A picture type. */
export type ContentImageType = (typeof CONTENT_IMAGE_TYPES)[number];

/**
 * Largest picture, in bytes. It travels base64 inside one admin request, whose
 * params are capped at 2 MiB, so the picture stays under about 1.4 MB.
 */
export const CONTENT_IMAGE_MAX_BYTES = 1_400_000;

/** A local day `YYYY-MM-DD` that exists in the calendar. */
export function isLocalDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

/** The picture type the bytes really are (by their first bytes), or undefined for anything else. */
export function sniffContentImage(b: Uint8Array): ContentImageType | undefined {
  const at = (i: number): number => b[i] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  const ascii = (from: number, to: number): string => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/** What is known about an item's picture without its bytes. */
export type ContentImageInfo = {
  mime: ContentImageType;
  size: number;
  /** SHA-256 (hex) of the bytes. */
  sha256: string;
  attachedAt: string;
};

/**
 * The owner's own records beside content items: the planned day of posting and
 * the attached picture. They are not part of her mind (no node data, no mind
 * event), so setting them changes nothing she sees or does. Only the owner's
 * desk writes them; the read API reads them.
 */
export interface ContentDeskRecords {
  /** The day the owner plans to post the item (`YYYY-MM-DD`), or null. */
  planOf(nodeId: string): string | null;
  /** Set (a day) or clear (null) the planned day. */
  setPlan(nodeId: string, day: string | null): void;
  /** The attached picture's facts, or null. */
  imageOf(nodeId: string): ContentImageInfo | null;
  /** The attached picture with its bytes, or null. */
  imageBytes(nodeId: string): (ContentImageInfo & { bytes: Buffer }) | null;
  /** Attach (replacing any earlier one) or remove (null) the picture. Bytes must be checked first. */
  setImage(nodeId: string, image: { mime: ContentImageType; bytes: Buffer } | null): void;
}

type ImageRow = {
  mime: string;
  size: number;
  sha256: string;
  attached_at: string;
};

const isImageType = (m: string): m is ContentImageType =>
  (CONTENT_IMAGE_TYPES as readonly string[]).includes(m);

/** Create the SQLite {@link ContentDeskRecords} (tables `content_plans`, `content_images`). */
export function createContentDeskRecords(db: Db, deps: { clock: Clock }): ContentDeskRecords {
  const now = (): string => deps.clock.now().toISOString();
  const info = (r: ImageRow | undefined): ContentImageInfo | null =>
    r && isImageType(r.mime)
      ? { mime: r.mime, size: r.size, sha256: r.sha256, attachedAt: r.attached_at }
      : null;
  return {
    planOf(nodeId) {
      const r = db
        .prepare<[string], { planned_for: string }>(
          'SELECT planned_for FROM content_plans WHERE node_id = ?',
        )
        .get(nodeId);
      return r && isLocalDay(r.planned_for) ? r.planned_for : null;
    },
    setPlan(nodeId, day) {
      if (day === null) {
        db.prepare('DELETE FROM content_plans WHERE node_id = ?').run(nodeId);
        return;
      }
      db.prepare(
        `INSERT INTO content_plans (node_id, planned_for, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (node_id) DO UPDATE SET planned_for = excluded.planned_for, updated_at = excluded.updated_at`,
      ).run(nodeId, day, now());
    },
    imageOf(nodeId) {
      return info(
        db
          .prepare<[string], ImageRow>(
            'SELECT mime, size, sha256, attached_at FROM content_images WHERE node_id = ?',
          )
          .get(nodeId),
      );
    },
    imageBytes(nodeId) {
      const r = db
        .prepare<[string], ImageRow & { bytes: Buffer }>(
          'SELECT mime, size, sha256, attached_at, bytes FROM content_images WHERE node_id = ?',
        )
        .get(nodeId);
      const i = info(r);
      return i && r ? { ...i, bytes: r.bytes } : null;
    },
    setImage(nodeId, image) {
      if (image === null) {
        db.prepare('DELETE FROM content_images WHERE node_id = ?').run(nodeId);
        return;
      }
      db.prepare(
        `INSERT INTO content_images (node_id, mime, bytes, size, sha256, attached_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (node_id) DO UPDATE SET mime = excluded.mime, bytes = excluded.bytes,
           size = excluded.size, sha256 = excluded.sha256, attached_at = excluded.attached_at`,
      ).run(
        nodeId,
        image.mime,
        image.bytes,
        image.bytes.byteLength,
        createHash('sha256').update(image.bytes).digest('hex'),
        now(),
      );
    },
  };
}
