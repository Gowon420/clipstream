'use strict';
// Local development store: JSON file for metadata, disk for video blobs.
// Same interface as store-azure.js so the server never knows which one is in use.
const fs = require('node:fs');
const path = require('node:path');

module.exports = function localStore(dataDir) {
  const blobDir = path.join(dataDir, 'blobs');
  const dbFile = path.join(dataDir, 'db.json');
  fs.mkdirSync(blobDir, { recursive: true });
  let db = { users: {}, videos: {}, comments: {} };
  if (fs.existsSync(dbFile)) db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const persist = () => fs.writeFileSync(dbFile, JSON.stringify(db));

  return {
    kind: 'local',
    async getUser(username) { return db.users[username] || null; },
    async createUser(user) { db.users[user.username] = user; persist(); },
    async listVideos(limit = 20) {
      return Object.values(db.videos).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
    },
    async getVideo(id) { return db.videos[id] || null; },
    async addVideo(video) { db.videos[video.id] = video; persist(); },
    async likeVideo(id) {
      const v = db.videos[id]; if (!v) return null;
      v.likes++; persist(); return v;
    },
    async countComment(id) { const v = db.videos[id]; if (v) { v.commentCount++; persist(); } },
    async addComment(c) { (db.comments[c.videoId] ||= []).push(c); persist(); },
    async listComments(videoId) { return (db.comments[videoId] || []).slice(-100); },
    async saveBlob(id, buffer) { await fs.promises.writeFile(path.join(blobDir, id), buffer); },
    async openBlob(id, start, end) {
      const file = path.join(blobDir, id);
      return fs.createReadStream(file, { start, end });
    },
    async ping() { return true; },
  };
};
