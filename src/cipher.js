'use strict';
// Cifra do que fica no disco, com a chave no Porta-chaves do macOS ou, em Linux, no porta-chaves do
// ambiente de trabalho (GNOME Keyring, KWallet).
const { safeStorage } = require('electron');

let plainText = false; // só nos testes

/**
 * Sem porta-chaves, o Electron em Linux diz que cifra mas usa uma chave pública, igual para todos, e
 * marca o resultado com "v10". Vale o mesmo que não cifrar, por isso não se aceita.
 */
const isPublicKey = (data) => process.platform === 'linux' && !plainText && data.subarray(0, 3).toString() === 'v10';

async function encrypt(text) {
  const data = await safeStorage.isAsyncEncryptionAvailable() && await safeStorage.encryptStringAsync(text);
  if (!data || isPublicKey(data)) throw new Error('O porta-chaves do sistema não está disponível.');
  return data;
}

const available = () => encrypt('teste').then(() => true, () => false);

const decrypt = async (data) => (await safeStorage.decryptStringAsync(data)).result;

function allowPlainText() {
  plainText = true;
  safeStorage.setUsePlainTextEncryption(true);
}

module.exports = { available, encrypt, decrypt, allowPlainText };
