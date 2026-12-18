// どの版として作られたか（vite.config.js の mode で決まる）
//   通常版        : 市民向け。アンケートあり
//   シンポジウム版: 救急シンポジウムの関係者配布用。アンケートなし（URL は /CPR-app/symposium/）
export const IS_SYMPOSIUM = import.meta.env.MODE === 'symposium';
export const EDITION_LABEL = IS_SYMPOSIUM ? '関係者配布用' : null;
