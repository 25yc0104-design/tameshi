'use strict';

// 同じフォルダにあるネットワーク処理を読み込む
import { RollbackNetwork } from './network.js';

// HTML上のキャンバスと描画用コンテキストを取得する
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
// 現在押されているキーコードを保存する集合
const keys = new Set();
// 1Pと2Pの体力バーを配列で取得する
const hpBars = [document.getElementById('hp1'), document.getElementById('hp2')];
// 制限時間表示、勝敗表示、接続状態表示を取得する
const timerDisplay = document.getElementById('timer');
const trainingDamageDisplay = document.getElementById('trainingDamage');
const damageDisplays = [
  document.getElementById('damage1'),
  document.getElementById('damage2'),
];
const resultDisplay = document.getElementById('result');
const connectionStatus = document.getElementById('connectionStatus');
const networkHud = document.getElementById('networkHud');
const networkHudStatus = document.getElementById('networkHudStatus');
const networkPingDisplay = document.getElementById('networkPing');
const networkDelayDisplay = document.getElementById('networkDelay');
const networkRollbackDisplay = document.getElementById('networkRollback');

// 1Pと2Pの操作キーをそれぞれ定義する
const keymap = [
  {
    // A/Dキーで左右移動
    left: 'KeyA',
    right: 'KeyD',
    // W/Sキーでジャンプ・しゃがみ
    jump: 'KeyW',
    down: 'KeyS',
    // U/I/O/Rキーで攻撃
    weak: 'KeyU',
    medium: 'KeyI',
    strong: 'KeyO',
    special: 'KeyR',
  },
  {
    // 矢印キーで左右移動とジャンプ・しゃがみ
    left: 'ArrowLeft',
    right: 'ArrowRight',
    jump: 'ArrowUp',
    down: 'ArrowDown',
    // 1/2/3/4キーで攻撃
    weak: 'Digit1',
    medium: 'Digit2',
    strong: 'Digit3',
    special: 'Digit4',
  },
];

// 入力ボタンと攻撃種類を対応付ける
const attackList = [
  ['weak', 1],
  ['medium', 2],
  ['strong', 3],
  ['special', 4],
];

// 攻撃種類ごとのダメージ
const damageByAttack = [0, 5, 9, 14, 20];
const GAME_MODE = {
  TRAINING: 'training',
  VERSUS: 'versus',
};
const movementSpeed = 2.7;
const backwardSpeedMultiplier = 0.7;
// 攻撃種類ごとの最大リーチ
const reachByAttack = [0, 78, 95, 115, 125];
// 通常攻撃の発生・持続・硬直フレーム
const attackTimings = [
  null,
  { startup: 4, active: 3, recovery: 7 },
  { startup: 6, active: 3, recovery: 13 },
  { startup: 10, active: 4, recovery: 18 },
  // 必殺技は下で合計28フレームとして扱う
  { total: 28 },
];
// ゲーム全体で共有する状態変数
let fighters;
let previousInput;
let remaining;
let gameOver;
let gameMode = GAME_MODE.TRAINING;
let localGameMode = GAME_MODE.TRAINING;
let damageDealt;
let lastFrame = performance.now();
let screenShake = 0;
let network;

// プレイヤーキャラクターの初期状態を作る
function createFighter(x, facing, color, darkColor) {
  return {
    // 座標とジャンプ速度
    x,
    y: 335,
    vy: 0,
    // 接地状態とジャンプ中の横移動係数
    onGround: true,
    jumpDir: 0,
    // 体力と向き
    hp: 100,
    facing,
    // 描画色
    color,
    darkColor,
    // ガード状態と攻撃・ヒット状態
    guard: false,
    attack: 0,
    attackFrame: 0,
    attackKind: 0,
    attackId: 0,
    hitId: 0,
    // 被ヒット硬直とガードエフェクト残り時間
    stun: 0,
    guardFlash: 0,
  };
}

// ラウンド開始時に両プレイヤーと時間を初期化する
function resetRound() {
  fighters = [
    createFighter(250, 1, '#d4fa58', '#788f31'),
    createFighter(710, -1, '#ff765f', '#a5423a'),
  ];
  // 前フレームの入力をプレイヤーごとに保持する
  previousInput = [{}, {}];
  // 制限時間は99秒
  remaining = 99;
  damageDealt = [0, 0];
  gameOver = false;
  screenShake = 0;
  resultDisplay.textContent = '';
  // 画面表示を初期状態に更新する
  updateHud();
}

// 指定プレイヤーが押しているキーを操作状態に変換する
function inputFor(player, usePlayerOneControls = false) {
  const layout = keymap[usePlayerOneControls ? 0 : player];
  const input = {};
  // 各操作名について、対応キーが押されているか調べる
  for (const [action, code] of Object.entries(layout)) {
    input[action] = keys.has(code);
  }
  return input;
}

// 攻撃可能なら攻撃を開始し、攻撃番号を進める
function startAttack(fighter, kind) {
  if (fighter.attack > 0 || fighter.stun > 0 || gameOver) {
    // 攻撃中・硬直中・ゲーム終了中は開始しない
    return false;
  }
  const timing = attackTimings[kind];
  // 攻撃の全フレーム数を設定する
  fighter.attack = timing.total ?? timing.startup + timing.active + timing.recovery;
  fighter.attackFrame = 0;
  fighter.attackKind = kind;
  // 同じ攻撃の再発を区別するため番号を増やす
  fighter.attackId += 1;
  return true;
}

function simulateGameFrame(inputs) {
  if (gameOver) {
    // 結果表示中は画面揺れだけ減少させる
    screenShake = Math.max(0, screenShake - 0.7);
    return;
  }

  // このゲームではフレーム進行を1倍で固定する
  const frameScale = 1;

  // 1Pと2Pを順番に更新する
  for (let index = 0; index < fighters.length; index += 1) {
    const fighter = fighters[index];
    const opponent = fighters[1 - index];
    const input = inputs[index];
    // ガードエフェクトの表示時間を減らす
    fighter.guardFlash = Math.max(0, fighter.guardFlash - frameScale);

    // 被ヒット硬直中は移動・攻撃を止める
    if (fighter.stun > 0) {
      fighter.stun = Math.max(0, fighter.stun - frameScale);
      fighter.guard = false;
      previousInput[index] = input;
      continue;
    }

    // 相手の方向を常に向く
    fighter.facing = opponent.x >= fighter.x ? 1 : -1;
    // キャラクターの背後方向への入力か判定する
    const holdingBackward = fighter.facing === 1 ? input.left : input.right;
    for (const [button, kind] of attackList) {
      // 今押していて、前フレームでは押していない場合だけ攻撃する
      if (input[button] && !previousInput[index][button]) {
        if (startAttack(fighter, kind)) {
          damageDealt[index] = 0;
        }
      }
    }

    // 地上で攻撃中でなければ後ろ下入力でガードする
    const attacking = fighter.attack > 0;
    fighter.guard = Boolean(
      fighter.onGround && !attacking && input.down && holdingBackward,
    );
    if (fighter.guard) {
      previousInput[index] = input;
      continue;
    }

    // 後退は前進の70%の速さで移動する
    if (!attacking) {
      const speed = holdingBackward
        ? movementSpeed * backwardSpeedMultiplier
        : movementSpeed;
      if (fighter.onGround && !input.jump) {
        if (input.left) fighter.x -= speed * frameScale;
        if (input.right) fighter.x += speed * frameScale;
        // キャラクターが画面外へ出ない範囲に制限する
        fighter.x = Math.max(60, Math.min(900, fighter.x));
      }

      if (input.jump && fighter.onGround) {
        fighter.onGround = false;
        fighter.vy = -8.8;
        const direction = input.left === input.right ? 0 : input.left ? -1 : 1;
        const movingBackward = direction !== 0 && direction !== fighter.facing;
        fighter.jumpDir = direction * (
          movingBackward ? backwardSpeedMultiplier : 1
        );
      }
    }

    // 空中では開始時に決めた方向へ進み、途中のキー入力は軌道に反映しない
    if (!fighter.onGround) {
      fighter.x += fighter.jumpDir * movementSpeed * frameScale;
      fighter.x = Math.max(60, Math.min(900, fighter.x));
      fighter.y += fighter.vy * frameScale;
      fighter.vy += 0.42 * frameScale;
      // 地面の高さ335を下回ったら着地する
      if (fighter.y >= 335) {
        fighter.y = 335;
        fighter.vy = 0;
        fighter.onGround = true;
        fighter.jumpDir = 0;
      }
    }

    // 移動・ジャンプ後にも相手の方向を更新する
    fighter.facing = opponent.x >= fighter.x ? 1 : -1;

    // 攻撃中なら攻撃フレームと当たり判定を更新する
    if (fighter.attack > 0) {
      fighter.attack = Math.max(0, fighter.attack - frameScale);
      fighter.attackFrame += frameScale;
      // 必殺技だけ独立した持続判定を使う
      const specialAttack = fighter.attackKind === 4;
      const timing = attackTimings[fighter.attackKind];
      const active = specialAttack
        ? fighter.attack > 4 && fighter.attack < 18
        : fighter.attackFrame >= timing.startup &&
          fighter.attackFrame < timing.startup + timing.active;
      // 相手との距離・向き・高さ・当たり済み状態を判定する
      const distance = opponent.x - fighter.x;
      const inRange =
        active &&
        Math.sign(distance) === fighter.facing &&
        Math.abs(distance) < reachByAttack[fighter.attackKind] &&
        Math.abs(opponent.y - fighter.y) < 47 &&
        fighter.hitId !== fighter.attackId;

      if (inRange) {
        // 攻撃が当たった攻撃番号を記録し、二重ヒットを防ぐ
        fighter.hitId = fighter.attackId;
        const guarded =
          opponent.guard &&
          opponent.facing === -fighter.facing;
        const damage = damageByAttack[fighter.attackKind];
        const damageToApply = guarded
          ? Math.max(1, Math.floor(damage * 0.18))
          : damage;
        damageDealt[index] = Math.min(opponent.hp, damageToApply);
        opponent.hp = Math.max(0, opponent.hp - damageToApply);

        screenShake = Math.max(screenShake, guarded ? 3 : 8);
        if (guarded) {
          opponent.guardFlash = 8;
        } else {
          opponent.stun = specialAttack ? 15 : 8;
        }
      }
    }
    previousInput[index] = input;
  }

  screenShake = Math.max(0, screenShake - 0.7);
  if (gameMode === GAME_MODE.VERSUS) {
    remaining = Math.max(0, remaining - 1 / 60);
  }
  if (
    fighters.some((fighter) => fighter.hp <= 0) ||
    (gameMode === GAME_MODE.VERSUS && remaining === 0)
  ) {
    gameOver = true;
  }
}

function drawArena() {
  // 背景全体を暗い色で塗る
  ctx.fillStyle = '#1a2725';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // 戦闘エリアの床部分を塗る
  ctx.fillStyle = '#202d2a';
  ctx.fillRect(0, 250, canvas.width, 180);
  // エリアの上端と下端に境界線を描く
  ctx.strokeStyle = '#40504a';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 250);
  ctx.lineTo(canvas.width, 250);
  ctx.moveTo(0, 430);
  ctx.lineTo(canvas.width, 430);
  ctx.stroke();
  // 床に並べた細かい模様を描く
  ctx.fillStyle = '#364b46';
  for (let x = 0; x < canvas.width; x += 40) {
    ctx.fillRect(x, 250, 16, 10);
  }
}

// キャラクターと攻撃エフェクトを描画する
function drawFighter(fighter) {
  const { x, y, facing, attack, attackKind, color, darkColor, guardFlash } = fighter;
  // 足元の影を描く
  ctx.fillStyle = '#111918';
  ctx.fillRect(x - 26, y + 12, 52, 6);

  // 体・頭・目を矩形で描く
  ctx.fillStyle = darkColor;
  ctx.fillRect(x - 16, y - 30, 32, 38);
  ctx.fillStyle = color;
  ctx.fillRect(x - 13, y - 33, 26, 31);
  ctx.fillStyle = '#1d2521';
  ctx.fillRect(x + (facing === 1 ? 2 : -8), y - 27, 6, 4);
  // 腕や脚を描く
  ctx.fillStyle = darkColor;
  ctx.fillRect(x - 15, y + 8, 10, 14);
  ctx.fillRect(x + 5, y + 8, 10, 14);
  ctx.fillStyle = color;
  ctx.fillRect(x - 16, y + 22, 12, 6);
  ctx.fillRect(x + 4, y + 22, 12, 6);
  // キャラクターの向きを示す部分を描く
  ctx.fillStyle = darkColor;
  ctx.fillRect(x + (facing === 1 ? 8 : -20), y - 23, 16, 8);

  // ガード成功時は半透明のガードエフェクトを描く
  if (guardFlash > 0) {
    ctx.save();
    ctx.globalAlpha = guardFlash / 8;
    ctx.strokeStyle = '#b7ffff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x + facing * 22, y - 10, 20 + (8 - guardFlash) * 2, -1.15, 1.15);
    ctx.stroke();
    ctx.fillStyle = '#eaffff';
    ctx.beginPath();
    ctx.arc(x + facing * 34, y - 18, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 攻撃中でなければ攻撃エフェクトは描画しない
  if (attack <= 0) {
    return;
  }
  // 攻撃の種類ごとにエフェクトの長さを選ぶ
  const attackReach =
    attackKind === 1 ? 45 :
    attackKind === 2 ? 60 :
    attackKind === 3 ? 76 : 86;
  // 必殺技だけ青緑色、それ以外はキャラクター色を使う
  ctx.fillStyle = attackKind === 4 ? '#63d6d2aa' : `${color}aa`;
  ctx.fillRect(x + facing * 18, y - 17, facing * attackReach, 12);
}

// 勝敗が決まったときの表示を更新する
function drawGameOver() {
  if (!gameOver) {
    resultDisplay.textContent = '';
    return;
  }
  // 画面全体を暗くする
  ctx.fillStyle = '#0c1110aa';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // 残り体力を比較して勝者または引き分けを決める
  const winner =
    fighters[0].hp === fighters[1].hp
      ? 'DRAW'
      : fighters[0].hp > fighters[1].hp
        ? 'PLAYER 1 WINS'
        : 'PLAYER 2 WINS';
  // 結果とリスタート方法を画面上に表示する
  resultDisplay.textContent = `${winner} · リスタートで再戦`;
}

// 体力バーと残り時間の表示を更新する
function updateHud() {
  hpBars[0].style.width = `${fighters[0].hp}%`;
  hpBars[1].style.width = `${fighters[1].hp}%`;
  timerDisplay.textContent = gameMode === GAME_MODE.TRAINING
    ? '∞'
    : String(Math.ceil(remaining)).padStart(2, '0');
  trainingDamageDisplay.hidden = gameMode !== GAME_MODE.TRAINING;
  damageDisplays.forEach((display, index) => {
    display.textContent = String(damageDealt[index]);
  });
}

function cloneState() {
  // ロールバック用に現在のゲーム状態を複製する
  return {
    fighters: fighters.map((fighter) => ({ ...fighter })),
    previousInput: previousInput.map((input) => ({ ...input })),
    remaining,
    gameOver,
    screenShake,
    damageDealt: [...damageDealt],
  };
}

function restoreState(state) {
  // 保存された状態を読み戻してゲームを再現する
  fighters = state.fighters.map((fighter) => ({ ...fighter }));
  previousInput = state.previousInput.map((input) => ({ ...input }));
  remaining = state.remaining;
  gameOver = state.gameOver;
  screenShake = state.screenShake;
  damageDealt = state.damageDealt ? [...state.damageDealt] : [0, 0];
}

// ネットワークから受け取った状態が正しい形式か確認する
function isValidState(state) {
  if (
    !state ||
    !Array.isArray(state.fighters) ||
    state.fighters.length !== 2 ||
    !Array.isArray(state.previousInput) ||
    state.previousInput.length !== 2 ||
    !Number.isFinite(state.remaining) ||
    typeof state.gameOver !== 'boolean' ||
    !Number.isFinite(state.screenShake) ||
    (
      state.damageDealt !== undefined &&
      (
        !Array.isArray(state.damageDealt) ||
        state.damageDealt.length !== 2 ||
        !state.damageDealt.every(Number.isFinite)
      )
    )
  ) {
    return false;
  }
  const fighterNumbers = [
    'x', 'y', 'vy', 'jumpDir', 'hp', 'facing', 'attack', 'attackFrame',
    'attackKind', 'attackId', 'hitId', 'stun', 'guardFlash',
  ];
  return state.fighters.every((fighter) =>
    fighter &&
    fighterNumbers.every((key) => Number.isFinite(fighter[key])) &&
    typeof fighter.onGround === 'boolean' &&
    typeof fighter.guard === 'boolean' &&
    typeof fighter.color === 'string' &&
    typeof fighter.darkColor === 'string',
  ) && state.previousInput.every((input) =>
    input && typeof input === 'object' && !Array.isArray(input),
  );
}

function updateFrameMeter() {
  // 攻撃フレーム表示要素を取得する
  const frameMeter = document.getElementById('frameMeter');
  const frameMeterButton = document.getElementById('openFrameMeterBtn');
  // ローカル対戦以外ではフレーム表示を隠す
  frameMeter.hidden = network?.role !== 'local';
  frameMeterButton.disabled = frameMeter.hidden;
  if (frameMeter.hidden) {
    return;
  }

  // 攻撃種類に表示名を対応付ける
  const attackNames = ['', '弱攻撃', '中攻撃', '強攻撃', '必殺技'];
  fighters.forEach((fighter, index) => {
    const playerNumber = index + 1;
    const marker = document.getElementById(`frameMarker${playerNumber}`);
    const status = document.getElementById(`frameStatus${playerNumber}`);
    const track = marker.parentElement;

    if (fighter.attackKind === 0) {
      status.textContent = '待機';
      track.dataset.running = 'false';
      track.dataset.active = '';
      track.style.gridTemplateColumns = '6fr 3fr 9fr';
      marker.style.left = '0%';
      return;
    }

    const configuredTiming = attackTimings[fighter.attackKind];
    const timing = configuredTiming.active === undefined
      ? fighter.attackKind === 4
        ? { startup: 10, active: 13, recovery: 5 }
        : { startup: configuredTiming.startup, active: 0, recovery: configuredTiming.recovery }
      : configuredTiming;
    const total = timing.startup + timing.active + timing.recovery;
    const frame = Math.min(total, Math.ceil(fighter.attackFrame));
    let phase = 'recovery';
    let phaseLabel = '硬直';
    if (fighter.attack > 0) {
      if (fighter.attackKind === 4) {
        if (fighter.attack > 4 && fighter.attack < 18) {
          phase = 'active';
          phaseLabel = '持続';
        } else if (fighter.attack >= 18) {
          phase = 'startup';
          phaseLabel = '発生';
        }
      } else if (frame < timing.startup) {
        phase = 'startup';
        phaseLabel = '発生';
      } else if (frame < timing.startup + timing.active) {
        phase = 'active';
        phaseLabel = '持続';
      }
      // 攻撃名・現在のフェーズ・経過フレームを表示する
      status.textContent = `${attackNames[fighter.attackKind]} · ${phaseLabel} · ${frame}F / ${total}F`;
      track.dataset.running = 'true';
      track.dataset.active = phase;
    } else {
      // 攻撃が終了した場合は終了状態を表示する
      status.textContent = `${attackNames[fighter.attackKind]} · 終了 · ${total}F`;
      track.dataset.running = 'false';
      track.dataset.active = '';
    }

    // 発生・持続・硬直の比率をゲージの幅に反映する
    track.style.gridTemplateColumns =
      `${timing.startup}fr ${timing.active}fr ${timing.recovery}fr`;
    // 現在フレーム位置にマーカーを移動する
    marker.style.left = `${Math.min(100, (frame / total) * 100)}%`;
  });
}

function updateGameModeButton() {
  const button = document.getElementById('toggleGameModeBtn');
  const isLocal = network.role === 'local';
  button.textContent = gameMode === GAME_MODE.TRAINING
    ? '対戦モードに切替'
    : 'トレーニングモードに切替';
  button.disabled = !isLocal;
}

function handleRoleChanged(role) {
  updateFrameMeter();
  if (role === 'local') {
    gameMode = localGameMode;
  } else {
    localGameMode = gameMode;
    gameMode = GAME_MODE.VERSUS;
  }
  updateGameModeButton();
  updateHud();
}

// 1フレーム分の画面を描画する
function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  // 画面揺れの量に応じて描画位置をランダムにずらす
  ctx.translate((Math.random() - 0.5) * screenShake, (Math.random() - 0.5) * screenShake);
  drawArena();
  fighters.forEach(drawFighter);
  ctx.restore();
  // 勝敗表示と各種HUDも更新する
  drawGameOver();
  updateHud();
  updateFrameMeter();
}

// ブラウザの再描画タイミングごとにゲームを進行する
function loop(now) {
  // タブ切り替え時などで極端に時間が進まないよう250msまで制限する
  const deltaTime = Math.min(250, now - lastFrame);
  lastFrame = now;
  if (!gameOver) {
    // ネットワーク側のフレーム進行を処理する
    network.advance(deltaTime);
  }
  // ネットワークの通信・ロールバック処理を更新する
  network.tick(now);
  // 毎フレーム画面を描画する
  draw();
  // 次のフレームでloop関数を呼ぶよう予約する
  requestAnimationFrame(loop);
}

// キーを押したとき、方向キーのブラウザ操作を止めてキーを記録する
window.addEventListener('keydown', (event) => {
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.code)) {
    event.preventDefault();
  }
  keys.add(event.code);
});

// キーを離したときは記録から削除する
window.addEventListener('keyup', (event) => {
  keys.delete(event.code);
});

// ウィンドウが非アクティブになったら押下状態をすべて解除する
window.addEventListener('blur', () => {
  keys.clear();
});

// ロールバックネットワークとゲーム処理を接続する
network = new RollbackNetwork({
  captureState: cloneState,
  restoreState,
  isValidState,
  simulateFrame: simulateGameFrame,
  inputFor,
  resetRound,
  resetClock: () => {
    // ラウンド再開時に前フレーム時刻を更新する
    lastFrame = performance.now();
  },
  roleChanged: handleRoleChanged,
  setNetworkStats: ({ pingMs, delayFrames, rollbackFrames, rollbackCount }) => {
    networkPingDisplay.textContent = pingMs === null ? '--' : `${pingMs} ms`;
    networkDelayDisplay.textContent = `${delayFrames}F`;
    networkRollbackDisplay.textContent = `${rollbackFrames}F / ${rollbackCount}回`;
    networkHud.hidden = network?.role === 'local';
  },
  setConnectionStatus: (message) => {
    // 接続状態をオンライン画面とHUDに表示する
    connectionStatus.textContent = message;
    networkHudStatus.textContent = message;
    networkHudStatus.title = message;
    networkHud.hidden = network?.role === 'local';
  },
});
const optionsMenu = document.getElementById('optionsMenu');
document.getElementById('toggleGameModeBtn').addEventListener('click', () => {
  if (network.role !== 'local') {
    return;
  }
  const currentHp = fighters.map((fighter) => fighter.hp);
  gameMode = gameMode === GAME_MODE.TRAINING
    ? GAME_MODE.VERSUS
    : GAME_MODE.TRAINING;
  localGameMode = gameMode;
  optionsMenu.open = false;
  updateGameModeButton();
  network.restart();
  fighters.forEach((fighter, index) => {
    fighter.hp = currentHp[index];
  });
  gameOver = fighters.some((fighter) => fighter.hp <= 0);
  updateHud();
  network.clearRollbackHistory();
});
document.getElementById('openControlsBtn').addEventListener('click', () => {
  optionsMenu.open = false;
  document.getElementById('controlsDialog').showModal();
});
document.getElementById('openFrameMeterBtn').addEventListener('click', () => {
  optionsMenu.open = false;
  document.getElementById('frameMeterDialog').showModal();
});
document.getElementById('openOnlineBtn').addEventListener('click', () => {
  optionsMenu.open = false;
  document.getElementById('onlineDialog').showModal();
});
document.addEventListener('click', (event) => {
  if (!optionsMenu.contains(event.target)) {
    optionsMenu.open = false;
  }
});
// フレーム表示を初期化し、最初の描画ループを開始する
updateFrameMeter();
updateGameModeButton();
requestAnimationFrame(loop);
