const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

function transferableArrayBuffer(value) {
  if (!value || !ArrayBuffer.isView(value)) return null;
  if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength && !(value.buffer instanceof SharedArrayBuffer)) {
    return value.buffer;
  }
  return null;
}

/**
 * 加密轨道 key 必须是 16 字节 Buffer：Buffer/Uint8Array 原样校验长度；
 * 32 位 hex 字符串按 hex 解码；其他形状一律明确失败，绝不静默用错 key。
 * 注意 Buffer.from('0011…')（无编码参数）会按 UTF-8 处理：16 字符的字符串
 * 会悄悄变成一个错误的 16 字节 key（长度检查通过、解密出垃圾），所以这里
 * 必须显式归一化，不能直接 Buffer.from(workerData.key)。
 */
function normalizeDecryptionKey(value) {
  if (typeof value === 'string') {
    if (!/^[a-fA-F0-9]{32}$/.test(value)) throw new Error('解密密钥必须是 16 字节');
    return Buffer.from(value, 'hex');
  }
  if (ArrayBuffer.isView(value)) {
    if (value.byteLength !== 16) throw new Error('解密密钥必须是 16 字节');
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error('解密密钥必须是 16 字节');
}

// Media parsing and sample decryption must not block Electron's cancellation IPC.
function decryptInWorker(payload, { signal, cancelToken } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || cancelToken?.reason) return reject(new Error('已取消'));
    const transferList = [];
    const inputBuf = transferableArrayBuffer(payload?.buffer);
    if (inputBuf) transferList.push(inputBuf);
    const worker = new Worker(__filename, { workerData: payload, ...(transferList.length ? { transferList } : {}) });
    let settled = false;
    const finish = async (error, result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', cancel);
      cancelToken?.unsubscribe?.(cancel);
      // Wait for the writer to stop before the caller removes temporary files.
      await worker.terminate();
      if (error) reject(error);
      else resolve(result?.buffer ? Buffer.from(result.buffer.buffer, result.buffer.byteOffset, result.buffer.byteLength) : undefined);
    };
    const cancel = () => { void finish(new Error('已取消')); };
    signal?.addEventListener('abort', cancel, { once: true });
    cancelToken?.subscribe?.(cancel);
    worker.once('message', result => void finish(result.error ? new Error(result.error) : null, result));
    worker.once('error', error => void finish(error));
    worker.once('exit', code => { if (!settled) void finish(new Error(`视频处理意外中断（${code}）`)); });
    if (signal?.aborted || cancelToken?.reason) cancel();
  });
}

if (!isMainThread) {
  try {
    const native = require('./hongguo');
    const key = normalizeDecryptionKey(workerData.key);
    if (workerData.srcPath) {
      native.decryptMp4File(workerData.srcPath, workerData.dstPath, key);
      parentPort.postMessage({ done: true });
    } else {
      const input = Buffer.isBuffer(workerData.buffer)
        ? workerData.buffer
        : Buffer.from(workerData.buffer.buffer, workerData.buffer.byteOffset, workerData.buffer.byteLength);
      const result = native.decryptMp4Buffer(input, key);
      const outBuf = transferableArrayBuffer(result);
      if (outBuf) parentPort.postMessage({ buffer: result }, [outBuf]);
      else parentPort.postMessage({ buffer: result });
    }
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
}

module.exports = { decryptInWorker, normalizeDecryptionKey };
