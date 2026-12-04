import type { Rect } from '@toets/protocol';

export type { Rect };

/** Opaque, driver-issued reference to an element. Valid until the element is detached. */
export type ElementRef = string & { readonly __elementRef: unique symbol };

/**
 * Platform-neutral state of one element at one moment. Matchers are implemented once,
 * in the core, against this shape; drivers and SDKs only need to fill it in faithfully.
 */
export interface ElementSnapshot {
  readonly ref: ElementRef;
  readonly testId: string | null;
  /** Visible text of the element including descendants, whitespace-normalized. */
  readonly text: string | null;
  readonly label: string | null;
  readonly bounds: Rect;
  /** Attached, non-zero size, not hidden by the platform. */
  readonly visible: boolean;
  /** Intersects the app viewport. */
  readonly inViewport: boolean;
  readonly focusable: boolean;
  readonly focused: boolean;
  /** The element or one of its descendants is focused. */
  readonly focusWithin: boolean;
  readonly enabled: boolean;
  readonly selected: boolean;
  /** The element or one of its descendants reports busy (loading). */
  readonly busy: boolean;
  /**
   * A system text field: the platform enters its text (web `input`, `textarea` and
   * `contenteditable`, Android `EditText`, tvOS text fields). App-drawn fields are not editable.
   */
  readonly editable: boolean;
  /**
   * Text of an editable element, `''` when empty, `null` for other elements. Never the
   * placeholder. Masked (one `•` per character) when {@link ElementSnapshot.secure}.
   */
  readonly value: string | null;
  /** A password field: its value and text are masked everywhere. */
  readonly secure: boolean;
}

export interface UINode extends ElementSnapshot {
  readonly children: readonly UINode[];
}

export interface UITree {
  readonly root: UINode;
  /**
   * Viewport size in the tree's coordinate space, and `pixelRatio`, the screenshot pixels per
   * tree unit, when the source knows it (an SDK's `viewport.pixelRatio`, a driver whose bounds
   * are screen pixels). Without it, the screenshot's size over the viewport's is the scale when
   * that is uniform, else 1.
   */
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly pixelRatio?: number;
  };
}

export interface LogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly timestamp: number;
  readonly source: 'app' | 'device' | 'driver';
  /** App entries (SDK `logs` domain): `console` output, or an `uncaught` error or rejection. */
  readonly kind?: 'console' | 'uncaught';
  /** The JS stack of an `uncaught` app entry, as the app's engine wrote it. */
  readonly stack?: string;
}
