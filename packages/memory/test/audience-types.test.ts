import type { Visibility } from '@yuki/events';
import { describe, expectTypeOf, it } from 'vitest';
import type {
  AttachmentRepository,
  DayEventRepository,
  SegmentRepository,
  TraceStore,
  Audience,
  MemoryRepository,
  MindRepository,
  NewMindNode,
  MessageRepository,
  NewMemory,
} from '../src/index.js';

/**
 * Type-level guard for audience safety: a repository method that returns anything
 * carrying a visibility label (a memory, a message, a hit wrapping one) must
 * take an `Audience` parameter.
 */
type CarriesContent<T> = T extends { visibility: Visibility }
  ? true
  : T extends readonly (infer U)[]
    ? CarriesContent<U>
    : T extends { ok: true; value: infer V }
      ? CarriesContent<V>
      : T extends object
        ? true extends { [K in keyof T]: CarriesContent<T[K]> }[keyof T]
          ? true
          : false
        : false;

type TakesAudience<P extends unknown[]> = true extends {
  [I in keyof P]: [Audience] extends [P[I]] ? true : false;
}[number]
  ? true
  : false;

type Violations<R> = {
  [K in keyof R]: R[K] extends (...args: infer P) => infer Ret
    ? true extends CarriesContent<Ret>
      ? TakesAudience<P> extends true
        ? never
        : K
      : never
    : never;
}[keyof R];

describe('audience-scoped repositories (type level)', () => {
  it('MemoryRepository has no unscoped read', () => {
    expectTypeOf<Violations<MemoryRepository>>().toEqualTypeOf<never>();
  });

  it('MessageRepository has no unscoped read', () => {
    expectTypeOf<Violations<MessageRepository>>().toEqualTypeOf<never>();
  });

  it('AttachmentRepository has no unscoped read', () => {
    expectTypeOf<Violations<AttachmentRepository>>().toEqualTypeOf<never>();
  });

  it('SegmentRepository and DayEventRepository have no unscoped read', () => {
    expectTypeOf<Violations<SegmentRepository>>().toEqualTypeOf<never>();
    expectTypeOf<Violations<DayEventRepository>>().toEqualTypeOf<never>();
  });

  it('TraceStore has no unscoped read (the operator reader is explicit)', () => {
    expectTypeOf<Violations<TraceStore>>().toEqualTypeOf<never>();
  });

  it('MindRepository has no unscoped read, and a new node cannot carry its own label', () => {
    expectTypeOf<Violations<MindRepository>>().toEqualTypeOf<never>();
    expectTypeOf<NewMindNode>().not.toHaveProperty('visibility');
  });

  it('the guard itself catches an unscoped read', () => {
    type Bad = { leak(id: string): { visibility: Visibility; content: string }[] };
    expectTypeOf<Violations<Bad>>().toEqualTypeOf<'leak'>();
  });

  it('a memory write cannot carry a visibility of its own', () => {
    expectTypeOf<NewMemory>().not.toHaveProperty('visibility');
  });
});
