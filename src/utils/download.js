const fs = require('fs');
const path = require('path');

// 通用的文件下载响应：支持 Range 断点续传、Content-Disposition 还原文件名
function sendFileWithRange(req, res, meta, fp) {
  const stat = fs.statSync(fp);
  const total = stat.size;
  const fileName = meta.originalName || path.basename(fp);

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', meta.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);

  const range = req.headers.range;
  if (range) {
    // 形如 "bytes=start-end"
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`);
      return res.end();
    }
    let start;
    let end;
    if (match[1] === '') {
      // 后缀区间 bytes=-N：取文件最后 N 个字节
      const suffix = match[2] === '' ? 0 : parseInt(match[2], 10);
      if (!suffix) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`);
        return res.end();
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = parseInt(match[1], 10);
      end = match[2] === '' ? total - 1 : parseInt(match[2], 10);
    }

    // 区间非法：起点越界或起点大于终点
    if (isNaN(start) || start >= total || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`);
      return res.end();
    }
    if (end >= total) end = total - 1;

    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', end - start + 1);
    const stream = fs.createReadStream(fp, { start, end });
    stream.on('error', () => { if (!res.headersSent) res.status(500); res.end(); });
    return stream.pipe(res);
  }

  // 无 Range：完整下载
  res.status(200);
  res.setHeader('Content-Length', total);
  const stream = fs.createReadStream(fp);
  stream.on('error', () => { if (!res.headersSent) res.status(500); res.end(); });
  stream.pipe(res);
}

module.exports = { sendFileWithRange };
