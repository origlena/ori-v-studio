import type { Metadata, Viewport } from 'next';
import { ThemeProvider } from '@/components/providers/ThemeProvider';
import { OfflineIndicator } from '@/components/layout/OfflineIndicator';
import './globals.css';

export const viewport: Viewport = {
  themeColor: '#080E1A',
  width: 'device-width',
  initialScale: 1,
};

export const metadata: Metadata = {
  title: 'ORI V STUDIO — Design. Code. Simulate. Build.',
  description:
    'Browser-based Electronics, Robotics, and IoT engineering studio with real AVR instruction simulation, Dependency Center, and user-managed Local Runtime compilation.',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'ORI V',
  },
  icons: {
    icon: '/icon.svg',
    apple: '/apple-touch-icon.png',
  },
  openGraph: {
    title: 'ORI V STUDIO — Design. Code. Simulate. Build.',
    description:
      'Design hardware schematics, compile firmware locally or in cloud sandboxes, and run real AVR microcontroller simulations in the browser.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'ORI V STUDIO — Design. Code. Simulate. Build.',
    description:
      'Electronics, Robotics, and IoT hardware design, compilation, and AVR simulation IDE.',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      data-scroll-behavior="smooth"
      className="dark"
      suppressHydrationWarning
    >
      <body
        className="min-h-screen bg-[#F8FAFC] text-slate-900 antialiased dark:bg-[#080E1A] dark:text-slate-100 selection:bg-blue-600/20 selection:text-blue-700 dark:selection:bg-cyan-500/25 dark:selection:text-cyan-200"
        suppressHydrationWarning
      >
        <ThemeProvider>
          {children}
          <OfflineIndicator />
        </ThemeProvider>
      </body>
    </html>
  );
}
