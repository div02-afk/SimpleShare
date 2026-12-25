interface LoaderProps {
  height?: number;
  width?: number;
}

const DOT_POSITIONS = [12.5, 52.5, 92.5];
/** When each dot starts to fade, row by row. */
const DOT_DELAYS_MS = [
  [0, 300, 800],
  [100, 600, 400],
  [700, 500, 200],
];

export default function Loader({ height = 40, width = 40 }: LoaderProps) {
  return (
    <svg
      role="img"
      aria-label="Loading"
      width={width}
      height={height}
      viewBox="0 0 105 105"
      fill="rgba(255,255,255,0.4)"
    >
      {DOT_DELAYS_MS.map((delays, row) =>
        delays.map((delay, column) => (
          <circle
            key={`${row}-${column}`}
            cx={DOT_POSITIONS[column]}
            cy={DOT_POSITIONS[row]}
            r="12.5"
          >
            <animate
              attributeName="fill-opacity"
              begin={`${delay}ms`}
              dur="1s"
              values="1;.2;1"
              calcMode="linear"
              repeatCount="indefinite"
            />
          </circle>
        ))
      )}
    </svg>
  );
}
