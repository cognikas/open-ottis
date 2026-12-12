import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { connection } from 'next/server';

export const metadata: Metadata = {
  title: 'Ottis manager',
  description: 'Read-only view of Ottis policy',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

// Every page renders per request (the CSP nonce reaches only dynamic pages).
export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection();
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
