import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COCKPIT_ALERTS } from '../src/alerts.js';
import { RACE_CARS } from '../src/config.js';
import { VOICE_CLIPS, ENGLISH_ALERT_CLIPS } from '../src/voice-clips.js';
import { EnglishAlertChannel } from '../src/english-alerts.js';
import { audioCache } from '../src/audio-cache.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const voiceIds = Object.keys(VOICE_CLIPS);
assert.equal(voiceIds.length, 6, '应保留 6 套 Kokoro 音色');
assert.ok(Object.keys(COCKPIT_ALERTS).length >= 14, '座舱告警数量不足');
assert.ok(Object.keys(ENGLISH_ALERT_CLIPS).length >= 13, '英文呼号数量不足');

let checkedClips = 0;
for (const [id, cfg] of Object.entries(COCKPIT_ALERTS)) {
  assert.ok(cfg.cn && cfg.tag && cfg.enCall, `${id} 缺少中文/标签/英文呼号`);
  assert.ok(['critical', 'warning', 'caution', 'info'].includes(cfg.severity), `${id} 级别非法`);
  assert.ok(cfg.cooldown > 0 && cfg.hold > 0, `${id} 冷却或显示时长非法`);
  assert.ok(ENGLISH_ALERT_CLIPS[cfg.enCall], `${id} 英文呼号 ${cfg.enCall} 未录制`);
  assert.ok([1, 3].includes(cfg.enRepeat ?? 3), `${id} 连播次数应为 1 或 3`);
  for (const voiceId of voiceIds) {
    const url = VOICE_CLIPS[voiceId][cfg.cn];
    assert.ok(url, `${id} 的中文文案「${cfg.cn}」在 ${voiceId} 音色中缺失，会退化为兜底句`);
    const file = path.join(root, 'public', url.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(file), `音频文件不存在：${file}`);
    checkedClips++;
  }
  const enFile = path.join(root, 'public', ENGLISH_ALERT_CLIPS[cfg.enCall].replace(/^\.\//, ''));
  assert.ok(fs.existsSync(enFile), `英文呼号文件不存在：${enFile}`);
}

// 首页选择每款赛车时，6 套音色都必须命中已录短句，不能退化到「收到，请保持注意」
for (const car of RACE_CARS) {
  for (const voiceId of voiceIds) {
    const url = VOICE_CLIPS[voiceId][car.name];
    assert.ok(url, `赛车「${car.name}」在 ${voiceId} 音色中缺失，会退化为兜底句`);
    assert.ok(fs.existsSync(path.join(root, 'public', url.replace(/^\.\//, ''))), `赛车音频不存在：${url}`);
    checkedClips++;
  }
}

// MP3 帧头一致性：Kokoro 正片均为 MPEG2 Layer3 / 64kbps / 24kHz / 单声道。
// 若误把 float32 PCM 直接交给 lameenc，生成的是 48kbps 的白噪声「沙沙声」，必须拦截。
const walkMp3 = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? walkMp3(p) : (e.name.endsWith('.mp3') ? [p] : []);
});
let checkedMp3 = 0;
for (const file of walkMp3(path.join(root, 'public', 'voice'))) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(4);
  fs.readSync(fd, head, 0, 4, 0);
  fs.closeSync(fd);
  assert.equal(head[0], 0xff, `MP3 同步头异常：${file}`);
  assert.equal((head[1] >> 3) & 3, 2, `MP3 版本异常：${file}`);
  assert.equal((head[1] >> 1) & 3, 1, `MP3 层异常：${file}`);
  assert.equal(head[2] >> 4, 8, `MP3 码率异常（疑似噪声音频）：${file}`);
  assert.equal((head[2] >> 2) & 3, 1, `MP3 采样率异常：${file}`);
  assert.equal((head[3] >> 6) & 3, 3, `MP3 声道异常：${file}`);
  checkedMp3++;
}
assert.ok(checkedMp3 >= 1400, `语音文件数量异常：${checkedMp3}`);

// 英文独立声道：三连播时序 + 高级别不被低级覆盖
const origPlay = audioCache.play;
const origPrewarm = audioCache.prewarm;
const origStop = audioCache.stop;
const played = [];
audioCache.prewarm = () => {};
audioCache.stop = () => {};
audioCache.play = (url, vol, opts = {}) => {
  played.push({ url, vol, at: performance.now() });
  setTimeout(() => opts.onEnded?.(), 1);
  return Promise.resolve(true);
};
const duckTimes = [];
const ch = new EnglishAlertChannel({ sfx: { duck: (sec) => duckTimes.push(sec) }, getVolume: () => 0.8 });
try {
  assert.equal(ch.play('PULL UP', 3, { priority: true }), true);
  await new Promise(r => setTimeout(r, 420));
  assert.equal(played.length, 3, 'PULL UP 应快速连播三次');
  const gaps = played.slice(1).map((p, i) => p.at - played[i].at);
  for (const g of gaps) assert.ok(g >= 90 && g <= 240, `连播间隔异常：${g.toFixed(1)}ms`);
  assert.ok(duckTimes[0] >= 4, '呼号期间应压低引擎环境音');

  played.length = 0;
  assert.equal(ch.play('STALL', 3, { priority: true }), true);
  assert.equal(ch.play('FUEL LOW', 3, { priority: false }), false, '低级呼号不应覆盖高级呼号');
  await new Promise(r => setTimeout(r, 420));
  assert.equal(played.length, 3, '应只播放高级呼号');
  assert.equal(played[0].url, ENGLISH_ALERT_CLIPS.STALL);

  ch.stop();
  played.length = 0;
  await new Promise(r => setTimeout(r, 200));
  assert.equal(played.length, 0, 'stop() 后不应继续补播');
} finally {
  audioCache.play = origPlay;
  audioCache.prewarm = origPrewarm;
  audioCache.stop = origStop;
}

console.log(`alert-clips OK · ${Object.keys(COCKPIT_ALERTS).length} 条告警 / ${checkedClips} 条中文音频 / ${Object.keys(ENGLISH_ALERT_CLIPS).length} 条英文呼号全部就绪`);
