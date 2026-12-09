interface TypingDotsProps {
  /** Compact size for sidebar rows and the status line. */
  size?: 'md' | 'sm';
  label?: string;
}

/** Three staggered bouncing dots indicating a character is composing a reply. */
export function TypingDots({ size = 'md', label }: TypingDotsProps) {
  return (
    <span
      className={size === 'sm' ? 'typing-dots typing-dots-sm' : 'typing-dots'}
      aria-hidden={label ? undefined : 'true'}
      aria-label={label}
      role={label ? 'status' : undefined}
    >
      <span />
      <span />
      <span />
    </span>
  );
}
