---
title: "[升级失效] 超星学术视频下载分析"
date: 2017-07-15
tags: ["Reverse", "Web", "AV"]
description: "分析超星学术视频 FLV 直链结构（server_id、video_id、teacher_id 与 video_number）并编写 Python 命令行批量解析下载脚本。"
---

> 本文同时发表在 [博客园 — \[升级失效\]超星学术视频下载分析](https://www.cnblogs.com/yaoz/p/7189174.html)。

## 链接格式与参数分析

目标 FLV 下载地址模板：

```text
http://video.superlib.com/shipin0(server_id)/cx/(id)/0/(teacher_id)/(video_number).flv
```

各字段含义与获取来源：

- **`server_id`**：范围 `1`–`4`（每个视频所在服务器不固定，需要依次探测可用节点）。
- **`id`**：课程对应的 `video_id`（一个 `video_id` 可能对应多个课程）。理想情况下可由课程页 URL 提取，例如 `http://video.chaoxing.com/serie_400008049.shtml` 对应 `8049`；但部分页面如 `serie_400015556.shtml` 实际 `id` 仍为 `8049`，此时可通过 IDM 抓包任一集直链后用 `-i` 参数手动指定。
- **`teacher_id`**：教师编号，可由教师介绍页 URL 获取，例如 `http://video.chaoxing.com/teacher_11996.shtml` 中的 `11996`。
- **`video_number`**：单集视频编号，可由播放页 URL 获取，例如 `http://video.chaoxing.com/play_400015556_101447.shtml` 中的 `101447`。

## Python 下载脚本

> 需配合 `wget.exe` 使用，也可按需替换为 `aria2c.exe` 等下载工具。

```python
# *-* coding:utf-8 *-*

import requests
from bs4 import BeautifulSoup
import os
import sys
import getopt


class Dlcx(object):
    # 初始化：检测链接是否有效
    def __init__(self, url, items='all', output='.\\', raw_options='', video_id=""):
        if url[:33] == 'http://video.chaoxing.com/serie_4' and url[41:] == '.shtml':
            self.url = url
            self.serverlist = ['1', '2', '3', '4', '5']
            self.items = items
            self.output = output + "\\"
            self.raw_options = raw_options
            self.video_id = video_id
        else:
            print('请检查链接格式, "cxdl.exe -h" 获取帮助')
            sys.exit(1)

    def getpage(self):
        session = requests.Session()
        headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:47.0) Gecko/20100101 Firefox/47.0'}
        self.r = session.get(self.url, headers=headers)

    def usefulserver(self):
        for j in self.serverlist:
            test_url = self.filelist[1][1][:33] + j + self.filelist[1][1][34:]
            try:
                requests.get(test_url, stream=True)
            except Exception:
                if j == '5':
                    sys.exit(1)
            else:
                self.server = j
                print("文件位于 " + j + " 号服务器")
                break
        for i in range(0, len(self.filelist)):
            self.filelist[i][1] = self.filelist[i][1][:33] + self.server + self.filelist[i][1][34:]
            self.filelist[i][0] = self.output + self.filelist[i][0]

    def getdllist(self):
        for i in range(34, 41):
            if self.url[i] != '0':
                not_zero = i
                break
        video_id = self.url[not_zero:self.url.index('shtml') - 1]
        if self.video_id != '':
            video_id = self.video_id
        rtext = self.r.text
        teacher_index = rtext.index('/teacher_')
        teacher_id = rtext[teacher_index + 9: teacher_index + 16]
        teacher = teacher_id[:teacher_id.index('.')]
        screen = BeautifulSoup(rtext, 'lxml').select('.screen')[1]
        all_a = screen.find_all('a')
        self.filelist = []
        for i in range(0, len(all_a)):
            proc = all_a[i]
            href = proc.attrs['href']
            filename = '第' + str(i + 1) + '集-' + proc.attrs['title'] + '.flv'
            href_id = href[href.rfind('_') + 1: href.index('.')]
            filehref = 'http://video.superlib.com/shipin0' + '0' + '/cx/' + video_id + '/0/' + teacher + '/' + href_id + '.flv'
            self.filelist.append([filename, filehref])

    def dl(self):
        if self.items == 'all':
            for task in self.filelist:
                os.system('wget.exe -O ' + task[0] + ' ' + task[1])
        else:
            if max(self.items) > len(self.filelist) or min(self.items) < 1:
                print("请求下载的编号不在编号区间")
                sys.exit(1)
            for i in self.items:
                rtc = os.system('wget.exe -c -O ' + self.filelist[i - 1][0] + ' ' + self.raw_options + ' ' + self.filelist[i - 1][1])
                while rtc:
                    rtc = os.system('wget.exe -c -O ' + self.filelist[i - 1][0] + ' ' + self.raw_options + ' ' + self.filelist[i - 1][1])


def extend(string, toint=False):
    ext = []
    start = 0
    end = 0
    i = 0
    while i < len(string):
        while string[i] != ',':
            i += 1
            if i == len(string):
                break
        end = i
        i += 1
        if toint:
            s = string[start:end]
            if '-' in s:
                if s.index('-') == 0:
                    sys.exit('不允许存在负数编号')
                for j in range(int(s[:s.index('-')]), int(s[s.index('-') + 1:]) + 1):
                    ext.append(j)
            else:
                ext.append(int(string[start:end]))
        else:
            ext.append(string[start:end])
        start = end + 1
    return ext


if __name__ == "__main__":
    version = "cxdl version 0.3  Time:2017/7/15  Author:iokeyz@Github  Blog:yaoz.cnblogs.com"
    helpdoc = r'''
++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++
用法：
    -h , --help       获取帮助信息
    -v , --version    获取版本信息
    -s , --serie      超星课程列表地址，多个用逗号分隔
    -g , --get        选择课程列表的某项或某几项（逗号分隔）下载，如："1,5-10,11"
    -o , --output     选择输出路径，如："D:\Download\"
    -r , --raw        透传 wget 命令参数，如："--limit-rate=1024k"
    -i , --id         手动指定 video_id（无法仅由列表页提取时使用）

例如：
    >>> cxdl.exe -s http://video.chaoxing.com/serie_400015556.shtml -r "--limit-rate=20k" -g 1,45-58,25 -i 8049
++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++
'''
    try:
        opts, args = getopt.getopt(sys.argv[1:], "hvs:g:o:r:i:", ["help", "version", "serie=", "get=", "output=", "raw=", "id="])
        all_opt = [opt_val[0] for opt_val in opts]
        all_val = [opt_val[1] for opt_val in opts]
        items = None
        output = None
        video_id = ''
        raw_options = ''
        if '-v' in all_opt or '--version' in all_opt:
            print(version)
        if '-h' in all_opt or '--help' in all_opt:
            print(helpdoc)
        elif '-s' in all_opt or '--serie' in all_opt:
            series = extend(all_val[all_opt.index('-s' if '-s' in all_opt else '--serie')], toint=False)
            if '-g' in all_opt or '--get' in all_opt:
                items = extend(all_val[all_opt.index('-g' if '-g' in all_opt else '--get')], toint=True)
            if '-o' in all_opt or '--output' in all_opt:
                output = all_val[all_opt.index('-o' if '-o' in all_opt else '--output')]
            if '-r' in all_opt or '--raw' in all_opt:
                raw_options = all_val[all_opt.index('-r' if '-r' in all_opt else '--raw')]
            if '-i' in all_opt or '--id' in all_opt:
                video_id = all_val[all_opt.index('-i' if '-i' in all_opt else '--id')]
            for s_url in series:
                dlcx = Dlcx(s_url, items or 'all', output or '.\\', raw_options or '', video_id)
                dlcx.getpage()
                dlcx.getdllist()
                print("开始下载：" + s_url)
                print("下载内容：" + str(items or 'all'))
                print("保存地址：" + (output or '.\\'))
                print("下载参数：" + raw_options + " -O filename.flv")
                dlcx.usefulserver()
                dlcx.dl()
        else:
            print(helpdoc)
    except getopt.GetoptError:
        print("getopt error!")
        sys.exit(1)
```
