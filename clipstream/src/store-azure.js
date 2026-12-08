'use strict';
// Production store: Azure Blob Storage (video media) + Azure Cosmos DB (metadata).
// SDKs are required lazily so local development needs no packages.
module.exports = function azureStore(cfg) {
  const { BlobServiceClient } = require('@azure/storage-blob');
  const { CosmosClient } = require('@azure/cosmos');

  const blobs = BlobServiceClient.fromConnectionString(cfg.storageConnection).getContainerClient(cfg.blobContainer);
  const cosmos = new CosmosClient(cfg.cosmosConnection);
  let users, videos, comments;

  const ready = (async () => {
    await blobs.createIfNotExists();
    const { database } = await cosmos.databases.createIfNotExists({ id: cfg.cosmosDb });
    // Partition keys chosen for even spread: users by username, videos by id, comments by videoId.
    users = (await database.containers.createIfNotExists({ id: 'users', partitionKey: '/username' })).container;
    videos = (await database.containers.createIfNotExists({ id: 'videos', partitionKey: '/id' })).container;
    comments = (await database.containers.createIfNotExists({ id: 'comments', partitionKey: '/videoId' })).container;
  })();

  const strip = (d) => { if (!d) return d; const { _rid, _self, _etag, _attachments, _ts, ...rest } = d; return rest; };

  return {
    kind: 'azure',
    async getUser(username) { await ready; const { resource } = await users.item(username, username).read(); return strip(resource) || null; },
    async createUser(u) { await ready; await users.items.create(u); },
    async listVideos(limit = 20) {
      await ready;
      const { resources } = await videos.items.query({
        query: 'SELECT * FROM c ORDER BY c.createdAt DESC OFFSET 0 LIMIT @n',
        parameters: [{ name: '@n', value: limit }],
      }).fetchAll();
      return resources.map(strip);
    },
    async getVideo(id) { await ready; const { resource } = await videos.item(id, id).read(); return strip(resource) || null; },
    async addVideo(v) { await ready; await videos.items.create(v); },
    async likeVideo(id) {
      await ready;
      const { resource } = await videos.item(id, id).patch([{ op: 'incr', path: '/likes', value: 1 }]);
      return strip(resource);
    },
    async countComment(id) { await ready; await videos.item(id, id).patch([{ op: 'incr', path: '/commentCount', value: 1 }]); },
    async addComment(c) { await ready; await comments.items.create(c); },
    async listComments(videoId) {
      await ready;
      const { resources } = await comments.items.query({
        query: 'SELECT TOP 100 * FROM c WHERE c.videoId = @v ORDER BY c.createdAt DESC',
        parameters: [{ name: '@v', value: videoId }],
      }, { partitionKey: videoId }).fetchAll();
      return resources.map(strip).reverse();
    },
    async saveBlob(id, buffer, contentType) {
      await ready;
      await blobs.getBlockBlobClient(id).uploadData(buffer, { blobHTTPHeaders: { blobContentType: contentType } });
    },
    async openBlob(id, start, end) {
      await ready;
      const res = await blobs.getBlockBlobClient(id).download(start, end - start + 1);
      return res.readableStreamBody;
    },
    async ping() { await ready; return true; },
  };
};
