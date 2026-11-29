import QRCode from 'qrcode';
import jsQR from 'jsqr';

declare global {
  interface Window {
    ENF_QR?: typeof QRCode;
    ENF_JSQR?: typeof jsQR;
  }
}

window.ENF_QR = QRCode;
window.ENF_JSQR = jsQR;
