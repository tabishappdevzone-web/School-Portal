// CampusFlow brand. The 3D logo supplied by the school owner is in docs/brand/campusflow-logo-3d.webp;
// public/brand holds the two web cuts made from it: the full logo and the square emblem tile.
export const BRAND = 'CampusFlow';
export const TAGLINE = 'School Management Portal';

/** Square emblem tile (mortarboard on an open book with the teal swoosh). */
export function LogoMark({ size = 40, title }: { size?: number; title?: string }) {
  return <img className="cf-mark" src="/brand/campusflow-emblem.webp" width={size} height={size}
    alt={title || ''} aria-hidden={title ? undefined : true} draggable={false} />;
}

/** The full 3D logo: emblem, CampusFlow, tagline and "Your School in Your Pocket". For light surfaces. */
export function FullLogo({ className = '' }: { className?: string }) {
  return <img className={`cf-full ${className}`} src="/brand/campusflow-logo.webp" width={1200} height={316}
    alt="CampusFlow — School Management Portal. Your School in Your Pocket" draggable={false} />;
}

/** "Campus" in navy, "Flow" in teal; always shown in Latin script, also in Urdu mode. */
export function Wordmark({ className = '' }: { className?: string }) {
  return <span className={`cf-word ${className}`} lang="en" dir="ltr" translate="no"><span className="cf-campus">Campus</span><span className="cf-flow">Flow</span></span>;
}
