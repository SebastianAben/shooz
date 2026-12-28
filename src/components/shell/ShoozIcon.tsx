interface ShoozIconProps {
  readonly className?: string;
}

/** 12x12 pixel football boot: the Shooz Coins icon and the loading spinner (docs/design-system.md §1.3). */
export function ShoozIcon({ className = "h-4 w-4" }: ShoozIconProps) {
  return (
    <svg
      viewBox="0 0 12 12"
      width="12"
      height="12"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      <rect x="2" y="1" width="3" height="1" fill="#FF7A6B" />
      <rect x="1" y="2" width="1" height="1" fill="#FF7A6B" />
      <rect x="2" y="2" width="2" height="1" fill="#FFB3A6" />
      <rect x="4" y="2" width="2" height="1" fill="#FF7A6B" />
      <rect x="1" y="3" width="4" height="1" fill="#FF7A6B" />
      <rect x="5" y="3" width="1" height="1" fill="#F4F7FB" />
      <rect x="1" y="4" width="5" height="1" fill="#FF7A6B" />
      <rect x="6" y="4" width="1" height="1" fill="#F4F7FB" />
      <rect x="1" y="5" width="1" height="1" fill="#B85736" />
      <rect x="2" y="5" width="6" height="1" fill="#FF7A6B" />
      <rect x="8" y="5" width="1" height="1" fill="#F4F7FB" />
      <rect x="1" y="6" width="2" height="1" fill="#B85736" />
      <rect x="3" y="6" width="8" height="1" fill="#FF7A6B" />
      <rect x="1" y="7" width="1" height="1" fill="#84262C" />
      <rect x="2" y="7" width="2" height="1" fill="#B85736" />
      <rect x="4" y="7" width="5" height="1" fill="#FF7A6B" />
      <rect x="9" y="7" width="1" height="1" fill="#FFB3A6" />
      <rect x="10" y="7" width="2" height="1" fill="#FF7A6B" />
      <rect x="1" y="8" width="2" height="1" fill="#84262C" />
      <rect x="3" y="8" width="3" height="1" fill="#B85736" />
      <rect x="6" y="8" width="6" height="1" fill="#FF7A6B" />
      <rect x="1" y="9" width="11" height="1" fill="#F4F7FB" />
      <rect x="1" y="10" width="1" height="1" fill="#9FB0C8" />
      <rect x="3" y="10" width="1" height="1" fill="#9FB0C8" />
      <rect x="7" y="10" width="1" height="1" fill="#9FB0C8" />
      <rect x="9" y="10" width="1" height="1" fill="#9FB0C8" />
      <rect x="11" y="10" width="1" height="1" fill="#9FB0C8" />
    </svg>
  );
}
