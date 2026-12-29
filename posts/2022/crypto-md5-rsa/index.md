---
title: "密码学基础备忘：MD5 与 RSA"
date: 2022-09-20
tags: ["Cryptography", "Reverse"]
description: "RFC 1321 MD5 分组填充与四轮非线性压缩流程伪代码，以及 RSA 加密与签名的填充差异及 Python 公钥解密示例。"
---

逆向与协议分析中常遇到的两类经典算法备忘。

## MD5 压缩流程

参考标准：[RFC 1321](https://datatracker.ietf.org/doc/html/rfc1321)

```cpp
// 填充和分组
M + P + L 
M：原始消息
P：填充 0x100...0 使得 (M + P) % 512 == 448
L：M 的长度

M[i] 表示将原始信息进行分组后的第 i 个信息分组，其中 i=1...N
X[i] 表示将M[i]进行分组后的第 i 个小分组，其中 i=1...16

A=0x67452301
B=0xefcdab89
C=0x98badcfe
D=0x10325476

// 常量表
T[i] = 2 ** 32 * abs(sin(i))

// 非线性函数
F(x,y,z) = (x & y) | ((~x) & z)
G(x,y,z) = (x & z) | (y & (~z))
H(x,y,z) = x ^ y ^ z
I(x,y,z) = y ^ (x | (~z))

for (j=1; j<=N; j++) {  //依次处理每个分组，其中N代表分组个数
    AA = A 
    BB = B 
    CC = C
    DD = D
    //开始处理分组，每个信息分组要经过4轮处理
    /* 第一轮 FF[abcd k s i] => a = b + ((a + F(b,c,d) + X[k] + T[i]) <<< s) */
    FF[ABCD 0 7 1] FF[DABC 1 12 2] FF[CDAB 2 17 3] FF[BCDA 3 22 4]
    FF[ABCD 4 7 5] FF[DABC 5 12 6] FF[CDAB 6 17 7] FF[BCDA 7 22 8]
    FF[ABCD 8 7 9] FF[DABC 9 12 10] FF[CDAB 10 17 11] FF[BCDA 11 22 12]
    FF[ABCD 12 7 13] FF[DABC 13 12 14] FF[CDAB 14 17 15] FF[BCDA 15 22 16]

    /* 第二轮 GG[abcd k s i] => a = b + ((a + G(b,c,d) + X[k] + T[i]) <<< s) */
    GG[ABCD 1 5 17] GG[DABC 6 9 18] GG[CDAB 11 14 19] GG[BCDA 0 20 20]
    GG[ABCD 5 5 21] GG[DABC 10 9 22] GG[CDAB 15 14 23] GG[BCDA 4 20 24]
    GG[ABCD 9 5 25] GG[DABC 14 9 26] GG[CDAB 3 14 27] GG[BCDA 8 20 28]
    GG[ABCD 13 5 29] GG[DABC 2 9 30] GG[CDAB 7 14 31] GG[BCDA 12 20 32]

    /* 第三轮 HH[abcd k s i] => a = b + ((a + H(b,c,d) + X[k] + T[i]) <<< s) */
    HH[ABCD 5 4 33] HH[DABC 8 11 34] HH[CDAB 11 16 35] HH[BCDA 14 23 36]
    HH[ABCD 1 4 37] HH[DABC 4 11 38] HH[CDAB 7 16 39] HH[BCDA 10 23 40]
    HH[ABCD 13 4 41] HH[DABC 0 11 42] HH[CDAB 3 16 43] HH[BCDA 6 23 44]
    HH[ABCD 9 4 45] HH[DABC 12 11 46] HH[CDAB 15 16 47] HH[BCDA 2 23 48]

    /*第四轮 II[abcd k s i] => a = b + ((a + I(b,c,d) + X[k] + T[i]) <<< s) */
    II[ABCD 0 6 49] II[DABC 7 10 50] II[CDAB 14 15 51] II[BCDA 5 21 52]
    II[ABCD 12 6 53] II[DABC 3 10 54] II[CDAB 10 15 55] II[BCDA 1 21 56]
    II[ABCD 8 6 57] II[DABC 15 10 58] II[CDAB 6 15 59] II[BCDA 13 21 60]
    II[ABCD 4 6 61] II[DABC 11 10 62] II[CDAB 2 15 63] II[BCDA 9 21 64]
    
    // 将当前消息分组的运算结果和上一次的结果进行累加
    A = A + AA
    B = B + BB
    C = C + CC
    D = D + DD
}
//最终我们按照低字节在前的顺序依次将 A,B,C,D 拼接起来就是 MD5
```

## RSA

### 加密和签名的差异

公钥和私钥都可用于加密和解密。

RSA 加密使用公钥加密私钥解密。

RSA 签名使用私钥加密公钥解密。

如果使用私钥做 RSA 加密，两者的差异只是填充方式不同。

```python
from base64 import b64decode
import rsa

with open("public.pem", "r") as pub:
    pem_public_key = pub.read()

def _rsa_decrypt(encrypt_text):
    b_pem_public_key = pem_public_key.encode('utf-8')
    key = rsa.PublicKey.load_pkcs1_openssl_pem(b_pem_public_key)

    encrypt_text = b64decode(encrypt_text)
    num = rsa.transform.bytes2int(encrypt_text)
    decrypto = rsa.core.decrypt_int(num, key.e, key.n)
    out = rsa.transform.int2bytes(decrypto)
    sep_idx = out.index(b"\x00", 2)
    return out[sep_idx + 1:].decode('utf-8')

encrypt_text = "base64_encoded"
print(_rsa_decrypt(encrypt_text))
```
