import type { CSSProperties } from 'react';
import styles from '../App.module.css';

/** Nominal page width (CSS px at 100%): 8.5 inches at 96 px per inch. */
const PAGE_WIDTH_PX = 816;
const PX_PER_INCH = 96;
const MARGIN_INCHES = 1;
const NUMERALS = [1, 2, 3, 4, 5, 6, 7] as const;

export interface WorkspaceRulerProps {
  /** Current document zoom as a ratio (1 = 100%). */
  readonly scale: number;
}

/** Quiet horizontal ruler above the document canvas: margin shading, inch ticks and margin markers. */
export function WorkspaceRuler({ scale }: WorkspaceRulerProps) {
  const style = { '--ruler-scale': scale } as CSSProperties;
  const leftMargin = MARGIN_INCHES * PX_PER_INCH;
  const rightMargin = PAGE_WIDTH_PX - MARGIN_INCHES * PX_PER_INCH;
  return (
    <div className={`${styles.workspaceRuler} no-print`} aria-hidden="true" style={style}>
      <div className={styles.workspaceRulerTrack}>
        <span
          className={styles.workspaceRulerMargin}
          style={{ left: 0, width: `calc(${leftMargin}px * var(--ruler-scale, 1))` }}
        />
        <span
          className={styles.workspaceRulerMargin}
          style={{
            left: `calc(${rightMargin}px * var(--ruler-scale, 1))`,
            right: 0,
          }}
        />
        <span className={styles.workspaceRulerTicks} />
        {NUMERALS.map((inch) => (
          <span
            key={inch}
            className={styles.workspaceRulerNumeral}
            style={{ left: `calc(${inch * PX_PER_INCH}px * var(--ruler-scale, 1))` }}
          >
            {inch}
          </span>
        ))}
        <span
          className={styles.workspaceRulerMarker}
          style={{ left: `calc(${leftMargin}px * var(--ruler-scale, 1))` }}
        />
        <span
          className={styles.workspaceRulerMarker}
          style={{ left: `calc(${rightMargin}px * var(--ruler-scale, 1))` }}
        />
      </div>
    </div>
  );
}
