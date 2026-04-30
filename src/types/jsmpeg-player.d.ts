declare module 'jsmpeg-player' {
  namespace JSMpeg {
    interface PlayerOptions {
      canvas?: HTMLCanvasElement;
      autoplay?: boolean;
      audio?: boolean;
      loop?: boolean;
      [key: string]: unknown;
    }
    class Player {
      constructor(url: string, options?: PlayerOptions);
      destroy(): void;
    }
  }
  export default JSMpeg;
}
