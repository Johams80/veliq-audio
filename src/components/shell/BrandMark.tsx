import { BRAND } from '../../config/brand';

export function BrandMark() {
  const { mark } = BRAND;
  return (
    <div className="brand" title={`${BRAND.name} (${BRAND.pronunciation}) — ${BRAND.tagline}`}>
      <span className="brand__tile" aria-hidden="true">
        <svg viewBox={mark.viewBox} width={20} height={20}>
          <path d={mark.chevron} fill="none" stroke="#fff" strokeWidth={7} strokeLinecap="round" strokeLinejoin="round" />
          <circle cx={mark.dot.cx} cy={mark.dot.cy} r={mark.dot.r + 1} fill="#fff" />
        </svg>
      </span>
      <span className="brand__text">
        <span className="brand__name">{BRAND.name}</span>
        <span className="brand__tagline">{BRAND.tagline}</span>
      </span>
    </div>
  );
}
