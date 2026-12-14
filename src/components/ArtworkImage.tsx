import { Disc3 } from 'lucide-react';
import { useEffect, useState } from 'react';

interface ArtworkImageProps {
  src?: string;
  alt: string;
  className?: string;
}

export function resolveArtworkSrc(rawUrl?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('/api/artwork-proxy?') ||
    trimmed.startsWith('/')
  ) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return `/api/artwork-proxy?url=${encodeURIComponent(trimmed)}`;
  }
  return trimmed;
}

export function ArtworkImage({ src, alt, className = 'w-14 h-14' }: ArtworkImageProps) {
  const [mode, setMode] = useState<'proxy' | 'direct' | 'failed'>('proxy');

  useEffect(() => {
    setMode('proxy');
  }, [src]);

  const trimmed = (src || '').trim();
  const proxied = resolveArtworkSrc(trimmed);
  const effectiveSrc = mode === 'proxy' ? proxied : trimmed;

  if (!trimmed || mode === 'failed') {
    return (
      <div
        className={`${className} shrink-0 rounded-lg bg-slate-100 dark:bg-[#1A2130] border border-slate-200 dark:border-white/10 flex items-center justify-center text-slate-400 dark:text-slate-500 select-none`}
        aria-label={alt}
      >
        <Disc3 className="w-5 h-5" />
      </div>
    );
  }

  return (
    <img
      src={effectiveSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => {
        if (mode === 'proxy' && proxied !== trimmed) {
          setMode('direct');
        } else {
          setMode('failed');
        }
      }}
      className={`${className} shrink-0 rounded-lg object-cover bg-slate-100 dark:bg-[#1A2130] border border-slate-200 dark:border-white/10`}
    />
  );
}
