import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  aesDecryptEzPay,
  aesEncryptEzPay,
  computeBdvCheckValue,
  computeBdvResponseCheckCode,
  computeInvoiceCheckCode,
  httpBuildQuery,
  pad32,
  rawUrlEncode,
  unpad32,
} from "../app/services/ezpay/crypto";

const vectorsPath = path.resolve(
  __dirname,
  "./fixtures/vectors.json",
);
const vectors = JSON.parse(fs.readFileSync(vectorsPath, "utf8")) as {
  AesEncryptionExample_Attachment1: {
    aes: {
      key: string;
      iv: string;
      plaintext: string;
      expected_output: string;
    };
  };
  CheckCodeExample_Attachment2: {
    sha256: {
      key_value: string;
      iv_value: string;
      sample_values: {
        InvoiceTransNo: string;
        MerchantID: string;
        MerchantOrderNo: string;
        RandomNum: string;
        TotalAmt: string;
      };
      expected_signature: string;
    };
  };
};

describe("ezPay crypto & official test vectors", () => {
  it("matches PDF Attachment 1 AES-256-CBC + 32-byte PKCS#7 vector 100%", () => {
    const vec = vectors.AesEncryptionExample_Attachment1.aes;
    const encrypted = aesEncryptEzPay(vec.plaintext, vec.key, vec.iv);
    expect(encrypted).toBe(vec.expected_output);

    const decrypted = aesDecryptEzPay(encrypted, vec.key, vec.iv);
    expect(decrypted).toBe(vec.plaintext);
  });

  it("matches PDF Attachment 2 CheckCode SHA-256 vector 100%", () => {
    const vec = vectors.CheckCodeExample_Attachment2.sha256;
    const signature = computeInvoiceCheckCode(
      vec.sample_values,
      vec.key_value,
      vec.iv_value,
    );
    expect(signature).toBe(vec.expected_signature);
  });

  it("matches BDV PDF Attachment 1/2/3/4 vectors 100%", () => {
    // Public sample key and IV from the ezPay barcode-verification document, not a live merchant.
    const key = "rsBjnIvMG3VMMWsEynTK3PWiGccHuYiV";
    const iv = "SdsatSdXm1vH7N3T";
    const postDataHex =
      "ed2d2219af6cc92b9504be630658c70bd5eea80358a675cfa2e2f110002b92af244814d24a937c339e7ce938b4a32653daf85ba9a871b8003b0a5aed4db5e9bf";

    const checkValue = computeBdvCheckValue(postDataHex, key, iv);
    expect(checkValue).toBe(
      "5D7A25D069D176C187A5161B77064DB1E49C4A7BEBC56D2A1CEBF743D019820B",
    );

    const encryptedResult =
      "0628256c389824ce257c6e8796707aa3bc803d2245f4894261dbae64ff9a51f34f519b79c3fd8892157a8703779ab7639c62c3d078e7c8a09006a27f4f8aefbb";
    expect(aesDecryptEzPay(encryptedResult, key, iv)).toBe(
      "CellphoneBarcode=%2FAAA.CCC&IsExist=N",
    );

    expect(computeBdvResponseCheckCode(encryptedResult, key, iv)).toBe(
      "052E06C3720642DE306C1C33F921713EA4BA6DB9970C78F6C98952D4E69E85F7",
    );
  });

  it("appends a full 32-byte padding block when plaintext is an exact 32-byte multiple", () => {
    const buf32 = Buffer.alloc(32, "A");
    const padded = pad32(buf32);
    expect(padded.length).toBe(64);
    expect(padded.subarray(32).every((b) => b === 32)).toBe(true);
    expect(unpad32(padded).equals(buf32)).toBe(true);
  });

  it("serializes httpBuildQuery and rawUrlEncode compatible with PHP", () => {
    expect(rawUrlEncode("/ABC.123")).toBe("%2FABC.123");
    expect(
      httpBuildQuery({
        RespondType: "JSON",
        EmptyField: "",
        Name: "王 小明",
        Skipped: undefined,
      }),
    ).toBe("RespondType=JSON&EmptyField=&Name=%E7%8E%8B+%E5%B0%8F%E6%98%8E");
  });
});
