interface ProgressBarProps {
  /** From 0 to 100. */
  value: number;
}

export default function ProgressBar({ value }: ProgressBarProps) {
  return (
    <div
      role="progressbar"
      aria-label="Transfer progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value)}
      className="h-1 overflow-hidden bg-[#a7caed]"
    >
      <div
        className="h-full origin-left bg-[#1976d2] transition-transform duration-400 ease-linear"
        style={{ transform: `scaleX(${value / 100})` }}
      />
    </div>
  );
}
