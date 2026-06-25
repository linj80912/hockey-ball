
const WebSocket = require('ws');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { BOARD_W, BOARD_H, PUCK_R, STICK_R, GOAL_X1, GOAL_X2, FRICTION, WALL_RESTITUTION, STICK_RESTITUTION, MAX_SPEED } = require('./gamesystem');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
};

const server = http.createServer((req, res) => {
  const urlPath = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  const filePath = path.join(__dirname, urlPath);
  const ext = path.extname(filePath);

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    } else {
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'text/plain' });
      res.end(content);
    }
  });
});

const wss = new WebSocket.Server({ server });

let users = {}; // 使用 userId 作為鍵，值為包含 playerSessions 的對象
let rooms = {};

// 用於暫存玩家斷線後的重連
let reconnectTimeouts = {}; // key: playerId, value: timeoutID

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += Math.floor(Math.random() * 9 + 1).toString();
  }
  return code;
}

function generateUniqueId() {
  return crypto.randomBytes(16).toString('hex');
}

// 加密函數
function encrypt(text, key) {
  const keyHash = crypto.createHash('sha256').update(key).digest();
  const iv = crypto.randomBytes(16); // 生成隨機 IV
  const cipher = crypto.createCipheriv('aes-256-cbc', keyHash, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  return {
    ciphertext: encrypted,
    iv: iv.toString('hex')
  };
}

// 解密函數
function decrypt(ciphertext, ivHex, key) {
  const keyHash = crypto.createHash('sha256').update(key).digest();
  const iv = Buffer.from(ivHex, 'hex');
  const encryptedText = Buffer.from(ciphertext, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', keyHash, iv);
  let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

// 計算 HMAC 的函數
function computeHMAC(message, key) {
  return crypto.createHmac('sha256', key).update(message).digest('hex');
}

// 生成唯一的訊息 ID
function generateMessageId() {
  return Math.random().toString(36).substring(2) + Date.now().toString(36);
}

// ─── 遊戲廣播 ───────────────────────────────────────────────
function broadcastToRoom(room, msg) {
  const str = JSON.stringify(msg);
  room.players.forEach(p => {
    if (p.ws.readyState === WebSocket.OPEN) p.ws.send(str);
  });
}

function broadcastGameState(room) {
  const gs = room.gameState;
  const msg = {
    type: 'gameState',
    state: {
      phase: gs.phase,
      puck: { x: gs.puck.x, y: gs.puck.y, vx: gs.puck.vx, vy: gs.puck.vy },
      sticks: {
        player1: { x: gs.sticks.player1.x, y: gs.sticks.player1.y },
        player2: { x: gs.sticks.player2.x, y: gs.sticks.player2.y }
      },
      score: { player1: gs.score.player1, player2: gs.score.player2 },
      timeLeft: gs.timeLeft,
      events: gs.events || []
    }
  };
  broadcastToRoom(room, msg);
  gs.events = [];
}

// ─── 物理引擎 ────────────────────────────────────────────────
function tickPhysics(room) {
  const gs = room.gameState;
  if (!gs || gs.phase !== 'playing') return;

  const { puck, sticks } = gs;

  // 摩擦力
  puck.vx *= FRICTION;
  puck.vy *= FRICTION;
  if (Math.hypot(puck.vx, puck.vy) < 0.02) { puck.vx = 0; puck.vy = 0; }

  // 移動
  puck.x += puck.vx;
  puck.y += puck.vy;

  // 左右牆壁
  if (puck.x - PUCK_R < 0) {
    puck.x = PUCK_R;
    puck.vx = Math.abs(puck.vx) * WALL_RESTITUTION;
    gs.events.push({ type: 'wallHit', side: 'left', x: puck.x, y: puck.y });
  }
  if (puck.x + PUCK_R > BOARD_W) {
    puck.x = BOARD_W - PUCK_R;
    puck.vx = -Math.abs(puck.vx) * WALL_RESTITUTION;
    gs.events.push({ type: 'wallHit', side: 'right', x: puck.x, y: puck.y });
  }

  // 上邊界（Player2 球門在 y=0）
  if (puck.y - PUCK_R < 0) {
    if (puck.x > GOAL_X1 && puck.x < GOAL_X2) {
      scoreGoal(room, 'player1');
      return;
    } else {
      puck.y = PUCK_R;
      puck.vy = Math.abs(puck.vy) * WALL_RESTITUTION;
      gs.events.push({ type: 'wallHit', side: 'top', x: puck.x, y: puck.y });
    }
  }

  // 下邊界（Player1 球門在 y=BOARD_H）
  if (puck.y + PUCK_R > BOARD_H) {
    if (puck.x > GOAL_X1 && puck.x < GOAL_X2) {
      scoreGoal(room, 'player2');
      return;
    } else {
      puck.y = BOARD_H - PUCK_R;
      puck.vy = -Math.abs(puck.vy) * WALL_RESTITUTION;
      gs.events.push({ type: 'wallHit', side: 'bottom', x: puck.x, y: puck.y });
    }
  }

  // Stick 碰撞
  ['player1', 'player2'].forEach(role => {
    const stick = sticks[role];
    const dx = puck.x - stick.x;
    const dy = puck.y - stick.y;
    const dist = Math.hypot(dx, dy);
    const minDist = PUCK_R + STICK_R;

    if (dist < minDist && dist > 0.001) {
      const nx = dx / dist;
      const ny = dy / dist;

      // 推出重疊
      puck.x = stick.x + nx * minDist;
      puck.y = stick.y + ny * minDist;

      // Stick 速度（由位置差計算）
      const svx = stick.x - (stick.prevX || stick.x);
      const svy = stick.y - (stick.prevY || stick.y);

      // 相對速度在法線方向的分量
      const relVn = (puck.vx - svx) * nx + (puck.vy - svy) * ny;

      if (relVn < 0) {
        const impulse = -(1 + STICK_RESTITUTION) * relVn;
        puck.vx += impulse * nx + svx * 0.8;
        puck.vy += impulse * ny + svy * 0.8;
      } else {
        // stick 靜止推開 puck
        puck.vx += svx * STICK_RESTITUTION;
        puck.vy += svy * STICK_RESTITUTION;
      }

      // 限速
      const spd = Math.hypot(puck.vx, puck.vy);
      if (spd > MAX_SPEED) {
        puck.vx = puck.vx / spd * MAX_SPEED;
        puck.vy = puck.vy / spd * MAX_SPEED;
      }

      const power = Math.hypot(puck.vx, puck.vy);
      if (power > 0.5) {
        gs.events.push({ type: 'stickHit', role, x: puck.x, y: puck.y, power });
      }
    }

    stick.prevX = stick.x;
    stick.prevY = stick.y;
  });

  // 計時模式倒數
  if (room.gameMode === 'timed' && gs.startTime) {
    const elapsed = (Date.now() - gs.startTime) / 1000;
    gs.timeLeft = Math.max(0, gs.totalTime - elapsed);
    if (gs.timeLeft <= 0) {
      endGame(room);
      return;
    }
  }
}

// ─── 得分 ─────────────────────────────────────────────────
function scoreGoal(room, scorer) {
  const gs = room.gameState;
  gs.phase = 'goal';
  gs.score[scorer]++;

  broadcastToRoom(room, {
    type: 'goalScored',
    scorer,
    score: { player1: gs.score.player1, player2: gs.score.player2 }
  });

  // 計分模式達標
  const target = parseInt(room.gameDuration) || 5;
  if (room.gameMode === 'score' && gs.score[scorer] >= target) {
    setTimeout(() => endGame(room, scorer), 1500);
    return;
  }

  // 2 秒後重置 puck
  setTimeout(() => {
    if (!room.gameState) return;
    // 上次得分方對手開球（朝對手發球）
    const initVy = scorer === 'player1' ? 2 : -2;
    gs.puck = { x: BOARD_W / 2, y: BOARD_H / 2, vx: 0, vy: initVy };
    gs.phase = 'playing';
  }, 2000);
}

// ─── 遊戲結束 ─────────────────────────────────────────────
function endGame(room, winner) {
  if (!room.gameState) return;
  const gs = room.gameState;
  gs.phase = 'ended';

  if (room.gameLoop) {
    clearInterval(room.gameLoop);
    room.gameLoop = null;
  }

  // 計時模式用分數判斷勝者
  if (!winner) {
    const { player1, player2 } = gs.score;
    if (player1 > player2) winner = 'player1';
    else if (player2 > player1) winner = 'player2';
    else winner = 'draw';
  }

  broadcastToRoom(room, {
    type: 'gameOver',
    winner,
    finalScore: { player1: gs.score.player1, player2: gs.score.player2 }
  });

  room.players.forEach(p => { p.isReady = false; });
  delete room.gameState;
}

// ─── 開始遊戲 ──────────────────────────────────────────────
function startGame(roomId) {
  const room = rooms[roomId];
  if (!room || room.players.length < 2) return;

  let serve = room.servePlayer || 'random';
  if (serve === 'random') serve = Math.random() < 0.5 ? 'player1' : 'player2';

  // 發球方朝對手方向給初速
  const initVy = serve === 'player1' ? -2 : 2;

  const gameMode = room.gameMode || 'timed';
  const gameDuration = parseInt(room.gameDuration) || 3;
  const totalTime = gameMode === 'timed' ? gameDuration * 60 : null;

  room.gameState = {
    phase: 'playing',
    puck: { x: BOARD_W / 2, y: BOARD_H / 2, vx: 0, vy: initVy },
    sticks: {
      player1: { x: BOARD_W / 2, y: BOARD_H * 0.8, prevX: BOARD_W / 2, prevY: BOARD_H * 0.8 },
      player2: { x: BOARD_W / 2, y: BOARD_H * 0.2, prevX: BOARD_W / 2, prevY: BOARD_H * 0.2 }
    },
    score: { player1: 0, player2: 0 },
    startTime: Date.now(),
    totalTime,
    timeLeft: totalTime,
    events: []
  };

  // 通知各玩家角色與初始狀態
  room.players.forEach((player, index) => {
    const role = index === 0 ? 'player1' : 'player2';
    player.role = role;
    if (player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(JSON.stringify({
        type: 'gameStarted',
        role,
        gameMode,
        gameDuration,
        initialState: room.gameState
      }));
    }
  });

  room.gameLoop = setInterval(() => {
    if (!rooms[roomId] || !rooms[roomId].gameState) {
      clearInterval(room.gameLoop);
      return;
    }
    tickPhysics(room);
    broadcastGameState(room);
  }, 1000 / 60);

  console.log(`Game started in room ${roomId}. Mode: ${gameMode}, Duration: ${gameDuration}, Serve: ${serve}`);
}

// ─── WebSocket ────────────────────────────────────────────
wss.on('connection', function connection(ws) {
  console.log('New WebSocket connection established.');

  ws.on('message', function incoming(message) {
    let data;
    try {
      data = JSON.parse(message);
    } catch (e) {
      console.error('Invalid JSON:', message);
      ws.send(JSON.stringify({ type: 'error', message: '無效的訊息格式。' }));
      return;
    }

    switch (data.type) {
      case 'init':
        {
          const { page, userId, playerId } = data;
          console.log(`Handling 'init' message. Page: ${page}, userId: ${userId}, playerId: ${playerId}`);
          if (page === 'index') {
            // 使用者不存在，創建新的 userId 和 playerId
            if (userId && users[userId]) {
              const newPlayerId = generateUniqueId();
              ws.userId = userId;
              ws.playerId = newPlayerId;
              users[userId].playerSessions[newPlayerId] = {
                ws,
                roomId: null,
                playerName: null,
                processedMessageIds: new Set()
              };
              ws.send(JSON.stringify({ type: 'init', userId, playerId: newPlayerId }));
              console.log(`Initialized a player session. userId: ${userId}, playerId: ${newPlayerId}`);
            } else {
              const newUserId = generateUniqueId();
              const newPlayerId = generateUniqueId();

              ws.userId = newUserId;
              ws.playerId = newPlayerId;

              // 初始化 users[newUserId] 和 users[newUserId].playerSessions
              users[newUserId] = {
                playerSessions: {}
              };

              users[newUserId].playerSessions[newPlayerId] = {
                ws,
                roomId: null,
                playerName: null,
                processedMessageIds: new Set()
              };

              // 發送 userId 和 playerId 給客戶端
              ws.send(JSON.stringify({ type: 'init', userId: newUserId, playerId: newPlayerId }));
              console.log(`Initialized new user and player session. userId: ${newUserId}, playerId: ${newPlayerId}`);


            }
          }

          if (page === 'lobby') {
            // 檢查 userId 和 playerId 的有效性
            if (userId && playerId && users[userId] && users[userId].playerSessions[playerId]) {
              const playerSession = users[userId].playerSessions[playerId];

              // 清除重連超時
              if (reconnectTimeouts[playerId]) {
                clearTimeout(reconnectTimeouts[playerId]);
                delete reconnectTimeouts[playerId];
              }

              // 更新 WebSocket 連線
              playerSession.ws = ws;
              ws.userId = userId;
              ws.playerId = playerId;

              const roomId = playerSession.roomId;
              const playerName = playerSession.playerName;

              if (roomId && playerName) {
                // 發送 initSuccess 訊息，包含 roomId 和 playerName
                ws.send(JSON.stringify({ type: 'initSuccess', message: '已成功重新連接。', roomId, playerName }));

                // 同步更新房間內玩家的 ws
                if (rooms[roomId]) {
                  rooms[roomId].players.forEach(player => {
                    if (player.playerId === playerId) {
                      player.ws = ws;
                      console.log(`Updated ws for playerId: ${player.playerId}`);
                    }
                  });

                  // 發送更新的玩家列表
                  const playerStatuses = rooms[roomId].players.map(p => ({
                    playerName: p.playerName,
                    isReady: p.isReady || false,
                    isHost: p.playerId === rooms[roomId].hostId
                  }));

                  rooms[roomId].players.forEach(player => {
                    player.ws.send(JSON.stringify({ type: 'updatePlayerList', playerStatuses }));
                    console.log(`Sent updatePlayerList to playerId: ${player.playerId}`);
                  });
                  console.log(`Sent updated player list to room: ${roomId}`);

                  // 發送聊天室歷史訊息給重新連接的玩家
                  if (rooms[roomId].chatHistory && rooms[roomId].chatHistory.length > 0) {
                    rooms[roomId].chatHistory.forEach(chatMessage => {
                      const messageToEncrypt = JSON.stringify({
                        message: chatMessage.message,
                        timestamp: Date.now().toString(),
                        messageId: generateMessageId()
                      });

                      const encryptedData = encrypt(messageToEncrypt, playerId);
                      const encryptedMessageForPlayer = encryptedData.ciphertext;
                      const ivForPlayer = encryptedData.iv;
                      const hmacForPlayer = computeHMAC(encryptedMessageForPlayer + ivForPlayer, playerId);

                      ws.send(JSON.stringify({
                        type: 'chat',
                        playerName: chatMessage.playerName,
                        message: encryptedMessageForPlayer,
                        iv: ivForPlayer,
                        hmac: hmacForPlayer,
                        encrypted: true
                      }));
                    });
                  }

                } else {
                  ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
                }

              } else {
                ws.send(JSON.stringify({ type: 'error', message: '您不在任何房間中。' }));
                ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
              }
            } else {
              ws.send(JSON.stringify({ type: 'error', message: '無效的 userId 或 playerId。' }));
              ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            }
          }
        }
        break;

      case 'createRoom':
        {
          let { playerName, userId, playerId } = data;
          console.log(`Handling 'createRoom'. userId: ${userId}, playerId: ${playerId}, playerName: ${playerName}`);

          if (!userId || !playerId) {
            ws.send(JSON.stringify({ type: 'error', message: '未設定 userId 或 playerId，無法創建房間。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            return;
          }

          if (!users[userId]) {
            users[userId] = { playerSessions: {} };
          }
          if (!users[userId].playerSessions[playerId]) {
            users[userId].playerSessions[playerId] = {};
          }

          const playerSession = users[userId].playerSessions[playerId];

          if (playerSession.roomId) {
            ws.send(JSON.stringify({ type: 'error', message: '您已在一個房間中，無法創建新房間。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            return;
          }

          const roomId = generateRoomCode();

          if (!playerName) playerName = '玩家一';

          rooms[roomId] = {
            roomId,
            hostId: playerId,
            players: [{ playerId, playerName, ws, userId }],
            chatHistory: []
          };

          playerSession.roomId = roomId;
          playerSession.playerName = playerName;
          playerSession.ws = ws;
          playerSession.processedMessageIds = new Set();

          ws.send(JSON.stringify({ type: 'roomCreated', roomId, playerName }));
          console.log(`Room created. roomId: ${roomId}, host playerId: ${playerId}, playerName: ${playerName}`);

          const playerStatuses = rooms[roomId].players.map(p => ({
            playerName: p.playerName,
            isReady: p.isReady || false,
            isHost: p.playerId === rooms[roomId].hostId
          }));

          rooms[roomId].players.forEach(player => {
            player.ws.send(JSON.stringify({ type: 'updatePlayerList', playerStatuses }));
          });
        }
        break;

      case 'joinRoom':
        {
          let { playerName, roomId, userId, playerId } = data;
          console.log(`Handling 'joinRoom'. userId: ${userId}, playerId: ${playerId}, playerName: ${playerName}, roomId: ${roomId}`);

          if (!users[userId]) {
            users[userId] = { playerSessions: {} };
          }
          if (!users[userId].playerSessions[playerId]) {
            users[userId].playerSessions[playerId] = {};
          }

          const playerSession = users[userId].playerSessions[playerId];

          if (playerSession.roomId) {
            ws.send(JSON.stringify({ type: 'error', message: '您已在一個房間中，無法加入新房間。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            return;
          }

          if (!rooms[roomId]) {
            ws.send(JSON.stringify({ type: 'error', message: '房間不存在。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            return;
          }

          if (rooms[roomId].players.length >= 2) {
            ws.send(JSON.stringify({ type: 'error', message: '房間已滿，無法加入。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            return;
          }

          if (!playerName) playerName = '玩家二';

          rooms[roomId].players.push({ playerId, playerName, ws, userId });

          playerSession.roomId = roomId;
          playerSession.playerName = playerName;
          playerSession.ws = ws;
          playerSession.processedMessageIds = new Set();

          ws.send(JSON.stringify({ type: 'roomJoined', roomId, playerName }));
          console.log(`Player joined room. roomId: ${roomId}, playerId: ${playerId}, playerName: ${playerName}`);

          rooms[roomId].players.forEach(player => {
            if (player.playerId !== playerId) {
              player.ws.send(JSON.stringify({ type: 'playerJoined', playerName }));
            }
          });

          const playerStatuses = rooms[roomId].players.map(p => ({
            playerName: p.playerName,
            isReady: p.isReady || false,
            isHost: p.playerId === rooms[roomId].hostId
          }));

          rooms[roomId].players.forEach(player => {
            player.ws.send(JSON.stringify({ type: 'updatePlayerList', playerStatuses }));
          });
        }
        break;

      case 'chat':
        {
          const { roomId, playerName, playerId, message, iv, hmac, encrypted } = data;
          const userId = ws.userId;

          if (!roomId || !rooms[roomId]) {
            ws.send(JSON.stringify({ type: 'error', message: '房間不存在。' }));
            return;
          }

          if (!message || !iv || !hmac || !encrypted) {
            ws.send(JSON.stringify({ type: 'error', message: '缺少必要的訊息參數。' }));
            return;
          }

          const localHMAC = computeHMAC(message + iv, playerId);
          if (hmac !== localHMAC) {
            ws.send(JSON.stringify({ type: 'error', message: '訊息驗證失敗。' }));
            return;
          }

          let decryptedMessage;
          try {
            decryptedMessage = decrypt(message, iv, playerId);
          } catch (e) {
            ws.send(JSON.stringify({ type: 'error', message: '訊息解密失敗。' }));
            return;
          }

          let decryptedData;
          try {
            decryptedData = JSON.parse(decryptedMessage);
          } catch (e) {
            ws.send(JSON.stringify({ type: 'error', message: '訊息格式錯誤。' }));
            return;
          }

          const { message: chatMessage, timestamp, messageId } = decryptedData;

          const playerSession = users[userId].playerSessions[playerId];
          if (playerSession.processedMessageIds.has(messageId)) {
            console.log(`Duplicate messageId detected: ${messageId}`);
            return;
          }
          playerSession.processedMessageIds.add(messageId);

          rooms[roomId].chatHistory.push({ playerName, message: chatMessage });

          rooms[roomId].players.forEach(player => {
            const messageToEncrypt = JSON.stringify({
              message: chatMessage,
              timestamp: Date.now().toString(),
              messageId: generateMessageId()
            });

            const encryptedData = encrypt(messageToEncrypt, player.playerId);
            const encryptedMessageForPlayer = encryptedData.ciphertext;
            const ivForPlayer = encryptedData.iv;
            const hmacForPlayer = computeHMAC(encryptedMessageForPlayer + ivForPlayer, player.playerId);

            player.ws.send(JSON.stringify({
              type: 'chat',
              playerName,
              message: encryptedMessageForPlayer,
              iv: ivForPlayer,
              hmac: hmacForPlayer,
              encrypted: true
            }));
          });
          console.log(`${playerName}: ${chatMessage}`);
        }
        break;

      case 'playerReadyToggle':
        {
          const { roomId, playerId, isReady } = data;
          console.log(`Handling 'playerReadyToggle'. roomId: ${roomId}, playerId: ${playerId}, isReady: ${isReady}`);

          if (rooms[roomId]) {
            const player = rooms[roomId].players.find(p => p.playerId === playerId);
            if (player) {
              player.isReady = isReady;

              const playerStatuses = rooms[roomId].players.map(p => ({
                playerName: p.playerName,
                isReady: p.isReady || false,
                isHost: p.playerId === rooms[roomId].hostId
              }));

              rooms[roomId].players.forEach(p => {
                p.ws.send(JSON.stringify({ type: 'updatePlayerList', playerStatuses }));
              });

              // 若雙方都準備好且尚未開始遊戲，啟動遊戲
              const allReady = rooms[roomId].players.length === 2 &&
                rooms[roomId].players.every(p => p.isReady);
              if (allReady && !rooms[roomId].gameState) {
                startGame(roomId);
              }
            } else {
              ws.send(JSON.stringify({ type: 'error', message: '找不到指定的玩家。' }));
              ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            }
          } else {
            ws.send(JSON.stringify({ type: 'error', message: '房間不存在。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
          }
        }
        break;

      case 'stickMove':
        {
          const { roomId, playerId, x, y } = data;
          if (!rooms[roomId] || !rooms[roomId].gameState) break;
          const gs = rooms[roomId].gameState;
          if (gs.phase !== 'playing') break;

          const playerIndex = rooms[roomId].players.findIndex(p => p.playerId === playerId);
          if (playerIndex === -1) break;
          const role = playerIndex === 0 ? 'player1' : 'player2';
          const stick = gs.sticks[role];

          stick.prevX = stick.x;
          stick.prevY = stick.y;

          // 限制在己方半場並防止超出邊界
          const clampedX = Math.max(STICK_R, Math.min(BOARD_W - STICK_R, x));
          let clampedY;
          if (role === 'player1') {
            clampedY = Math.max(BOARD_H / 2 + STICK_R, Math.min(BOARD_H - STICK_R, y));
          } else {
            clampedY = Math.max(STICK_R, Math.min(BOARD_H / 2 - STICK_R, y));
          }

          stick.x = clampedX;
          stick.y = clampedY;
        }
        break;

      case 'updateGameSettings':
        {
          const { roomId, gameMode, gameDuration } = data;
          if (rooms[roomId]) {
            rooms[roomId].gameMode = gameMode;
            rooms[roomId].gameDuration = gameDuration;

            rooms[roomId].players.forEach(player => {
              player.ws.send(JSON.stringify({
                type: 'gameSettingsUpdated',
                gameMode,
                gameDuration
              }));
            });

            console.log(`Game settings updated for room ${roomId}: Mode=${gameMode}, Duration=${gameDuration}`);
          } else {
            ws.send(JSON.stringify({ type: 'error', message: '房間不存在。' }));
          }
        }
        break;

      case 'selectServePlayer':
        {
          const { roomId, player } = data;
          if (rooms[roomId]) {
            rooms[roomId].servePlayer = player;

            rooms[roomId].players.forEach(p => {
              p.ws.send(JSON.stringify({
                type: 'gameSettingsUpdated',
                servePlayer: player
              }));
            });

            console.log(`Serve player selected for room ${roomId}: ${player}`);
          } else {
            ws.send(JSON.stringify({ type: 'error', message: '房間不存在。' }));
          }
        }
        break;

      case 'leaveRoom':
        {
          const { roomId, userId, playerId } = data;
          console.log(`Handling 'leaveRoom'. roomId: ${roomId}, userId: ${userId}, playerId: ${playerId}`);

          if (!roomId || !rooms[roomId]) {
            ws.send(JSON.stringify({ type: 'error', message: '房間不存在。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            return;
          }

          const playerIndex = rooms[roomId].players.findIndex(player => player.playerId === playerId && player.userId === userId);
          if (playerIndex === -1) {
            ws.send(JSON.stringify({ type: 'error', message: '找不到指定的玩家。' }));
            ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
            return;
          }

          // 若遊戲進行中，停止遊戲迴圈
          if (rooms[roomId].gameLoop) {
            clearInterval(rooms[roomId].gameLoop);
            rooms[roomId].gameLoop = null;
          }
          if (rooms[roomId].gameState) {
            delete rooms[roomId].gameState;
          }

          const [removedPlayer] = rooms[roomId].players.splice(playerIndex, 1);
          console.log(`Player removed: ${removedPlayer.playerName} from room: ${roomId}`);

          if (users[userId] && users[userId].playerSessions[playerId]) {
            delete users[userId].playerSessions[playerId];
          }

          if (rooms[roomId].hostId === removedPlayer.playerId) {
            if (rooms[roomId].players.length > 0) {
              const newHost = rooms[roomId].players[0];
              rooms[roomId].hostId = newHost.playerId;

              if (newHost.playerName === '玩家二') {
                newHost.playerName = '玩家一';
                const newHostSession = users[newHost.userId].playerSessions[newHost.playerId];
                if (newHostSession) newHostSession.playerName = newHost.playerName;
                newHost.ws.send(JSON.stringify({ type: 'nameUpdated', newName: newHost.playerName }));
              }
            }
          }

          rooms[roomId].players.forEach(player => {
            player.ws.send(JSON.stringify({ type: 'playerLeft', playerName: removedPlayer.playerName }));
          });

          const playerStatuses = rooms[roomId].players.map(p => ({
            playerName: p.playerName,
            isReady: p.isReady || false,
            isHost: p.playerId === rooms[roomId].hostId
          }));

          rooms[roomId].players.forEach(player => {
            player.ws.send(JSON.stringify({ type: 'updatePlayerList', playerStatuses }));
          });

          if (rooms[roomId].players.length === 0) {
            delete rooms[roomId];
            console.log(`Room ${roomId} deleted as it became empty.`);
          }

          ws.send(JSON.stringify({ type: 'leftRoom', roomId }));
          ws.send(JSON.stringify({ type: 'redirect', page: 'index' }));
        }
        break;

      default:
        console.log('Unknown message type:', data.type);
        ws.send(JSON.stringify({ type: 'error', message: '未知的訊息類型。' }));
        break;
    }
  });

  ws.on('close', function close() {
    if (ws.userId && ws.playerId && users[ws.userId] && users[ws.userId].playerSessions[ws.playerId]) {
      const userId = ws.userId;
      const playerId = ws.playerId;
      const playerSession = users[userId].playerSessions[playerId];
      const { roomId, playerName } = playerSession;

      console.log(`Player disconnected. userId: ${userId}, playerId: ${playerId}, roomId: ${roomId}`);

      if (roomId && rooms[roomId]) {
        reconnectTimeouts[playerId] = setTimeout(() => {
          if (users[userId] && users[userId].playerSessions[playerId]) {
            const playerIndex = rooms[roomId] && rooms[roomId].players.findIndex(player => player.playerId === playerId && player.userId === userId);
            if (rooms[roomId] && playerIndex !== -1) {
              const [removedPlayer] = rooms[roomId].players.splice(playerIndex, 1);
              console.log(`Player removed due to timeout: ${removedPlayer.playerName} from room: ${roomId}`);

              // 停止遊戲迴圈
              if (rooms[roomId].gameLoop) {
                clearInterval(rooms[roomId].gameLoop);
                rooms[roomId].gameLoop = null;
              }
              if (rooms[roomId].gameState) {
                delete rooms[roomId].gameState;
              }

              if (rooms[roomId].hostId === removedPlayer.playerId) {
                if (rooms[roomId].players.length > 0) {
                  const newHost = rooms[roomId].players[0];
                  rooms[roomId].hostId = newHost.playerId;

                  if (newHost.playerName === '玩家二') {
                    newHost.playerName = '玩家一';
                    const newHostSession = users[newHost.userId] && users[newHost.userId].playerSessions[newHost.playerId];
                    if (newHostSession) newHostSession.playerName = newHost.playerName;
                    newHost.ws.send(JSON.stringify({ type: 'nameUpdated', newName: newHost.playerName }));
                  }
                }
              }

              rooms[roomId].players.forEach(player => {
                player.ws.send(JSON.stringify({ type: 'playerLeft', playerName: removedPlayer.playerName }));
              });

              const playerStatuses = rooms[roomId].players.map(p => ({
                playerName: p.playerName,
                isReady: p.isReady || false,
                isHost: p.playerId === rooms[roomId].hostId
              }));

              rooms[roomId].players.forEach(player => {
                player.ws.send(JSON.stringify({ type: 'updatePlayerList', playerStatuses }));
              });

              if (rooms[roomId].players.length === 0) {
                delete rooms[roomId];
                console.log(`Room ${roomId} deleted as it became empty.`);
              }
            }
          }

          if (users[userId] && users[userId].playerSessions[playerId]) {
            delete users[userId].playerSessions[playerId];
          }

          delete reconnectTimeouts[playerId];
        }, 10000);
        console.log(`Set reconnect timeout for playerId: ${playerId}`);
      }
    }
  });
});

// 啟動伺服器
const PORT = process.env.PORT || 3000;
server.listen(PORT, function listening() {
  console.log(`伺服器已啟動：http://localhost:${PORT}`);
});
