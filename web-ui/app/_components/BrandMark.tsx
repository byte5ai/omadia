/**
 * The idaria mark: an open arc with a dot, the same geometry as the website's
 * BrandMark (byte5ai/idaria-website) and the desktop app icon. It is drawn
 * next to the `.font-logo` wordmark, never instead of it, so it is decorative
 * (`aria-hidden`): the wordmark or the surrounding link carries the name.
 *
 * Colour comes from `currentColor`, so the caller sets it with a text class
 * and the mark follows the Lume theme like the wordmark does.
 */
export function BrandMark({
  size,
  className = '',
}: {
  /** Edge length in px; match it to the wordmark's font size. */
  size: number;
  className?: string;
}): React.ReactElement {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 32 150 150"
      width={size}
      height={size}
      className={`shrink-0 ${className}`}
    >
      <path
        d="M24.14 82.49A47 47 0 1 1 24.14 132.31"
        fill="none"
        stroke="currentColor"
        strokeWidth="16"
        strokeLinecap="round"
      />
      <circle cx="64" cy="107.4" r="11.5" fill="currentColor" />
    </svg>
  );
}
