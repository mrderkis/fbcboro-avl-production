import localFont from 'next/font/local';
import { Poppins } from 'next/font/google';

// Same two faces the Matrix displays use, so the meeting board reads as part of
// the same system. The files live under the matrix route — referenced across
// rather than duplicated.
const larken = localFont({
  src: [
    { path: '../matrix/Fonts/larkenvariablegx.ttf', style: 'normal' },
    { path: '../matrix/Fonts/larkenvariableitalicgx.ttf', style: 'italic' },
  ],
  variable: '--font-larken',
});

const poppins = Poppins({
  subsets: ['latin'],
  weight: ['400', '700', '900'],
  variable: '--font-poppins',
});

export default function ProductionMeetingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className={`${larken.variable} ${poppins.variable} flex-1 min-h-0 flex flex-col`}>
      {children}
    </div>
  );
}
