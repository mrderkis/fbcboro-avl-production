import localFont from 'next/font/local';
import { Poppins } from 'next/font/google';

const larken = localFont({
  src: [
    { path: './Fonts/larkenvariablegx.ttf', style: 'normal' },
    { path: './Fonts/larkenvariableitalicgx.ttf', style: 'italic' },
  ],
  variable: '--font-larken',
});

const poppins = Poppins({
  subsets: ['latin'],
  weight: ['400', '700', '900'],
  variable: '--font-poppins',
});

export default function MatrixLayout({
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
