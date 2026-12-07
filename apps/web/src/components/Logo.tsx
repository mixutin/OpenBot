/** The OpenBot mark: a brass ring around a solid core. */
export function LogoMark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8" fill="none" stroke="var(--brass)" strokeWidth="2.25" />
      <circle cx="12" cy="12" r="2.75" fill="var(--brass)" />
    </svg>
  );
}
