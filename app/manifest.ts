import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'ORI V STUDIO',
    short_name: 'ORI V',
    description:
      'Build. Code. Connect. Simulate. Browser-based Electronics, Robotics, and IoT development platform.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#080E1A',
    theme_color: '#080E1A',
    icons: [
      {
        src: '/pwa-192x192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-maskable-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
