/** the hive's hex logo */
export function Hex({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M16 2l12 7v14l-12 7-12-7V9z" fill="var(--honey)" />
      <path d="M16 9l6 3.5v7L16 23l-6-3.5v-7z" fill="var(--bg)" opacity=".85" />
    </svg>
  );
}
