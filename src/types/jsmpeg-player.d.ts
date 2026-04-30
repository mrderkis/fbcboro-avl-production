declare module 'jsmpeg-player' {
  namespace JSMpeg {
    interface VideoElementOptions {
      canvas?: HTMLCanvasElement | string;
      autoplay?: boolean;
      control?: boolean;
      picMode?: boolean;
      loop?: boolean;
      autoSetWrapperSize?: boolean;
      [key: string]: unknown;
    }
    class VideoElement {
      constructor(
        wrapper: HTMLElement,
        videoUrl: string,
        options?: VideoElementOptions,
        overlayOptions?: Record<string, unknown>,
      );
      destroy(): void;
      play(): void;
      pause(): void;
      stop(): void;
    }
  }
  export default JSMpeg;
}
