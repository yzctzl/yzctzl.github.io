---
title: "arabidopsis.space"
date: 2018-09-13
tags: ["Linux", "Server", "Nginx", "Diary"]
description: "2018 年搭建 arabidopsis.space 服务器的完整配置记录（CentOS 7 换核与 lotServer/BBR、Brook、LNMP、Aria2/rTorrent、vsftpd/sshd 与 acme.sh HTTPS），以及当晚修车与阳澄湖下地笼的随笔。"
---

> 迁自博客园旧站（2018-09-13 归档）。

## 准备工作
创建用户，设置用户

```bash
# 新建一个非root用户
adduser iokeyz
passwd iokeyz
gpasswd -a iokeyz wheel
```
### other
安装设置一些其他的配置
```bash
yum install lrzsz aria2 unzip
chmod +x /etc/rc.d/rc.local
# 设置nginx用户密码和用户目录
passwd nginx
usermod --home /usr/share/nginx/html/wordpress/ nginx
```

## 降内核上lotServer
### 降内核
从[支持列表](https://github.com/0oVicero0/serverSpeeder_kernel/blob/master/serverSpeeder.txt)中找到最相近的内核替换安装
```bash
# 无法更新到最新的3.11.71.0版本的lotserver,kernel：3.10.0-862.el7.x86_64
# 安装旧内核
rpm -ivh https://buildlogs.centos.org/c7.1511.00/kernel/20151119220809/3.10.0-327.el7.x86_64/kernel-3.10.0-327.el7.x86_64.rpm --force
# 查看启动顺序
awk -F\' '$1=="menuentry " {print i++ " : " $2}' /etc/grub2.cfg
# 设置默认启动内核为旧版本内核
grub2-set-default `awk -F\' '$1=="menuentry " {print i++ " : " $2}' /etc/grub2.cfg | grep '(3.10.0-327.el7.x86_64) 7 (Core)'|awk '{print $1}'`
grub2-editenv list
```
### 上lotserver
使用萌咖大佬脚本安装lotserver
```bash
# 提示ifconfig找不到，先安装net-tools
yum -y install net-tools moreutils
wget --no-check-certificate -qO /tmp/appex.sh "https://raw.githubusercontent.com/0oVicero0/serverSpeeder_Install/master/appex.sh" && bash /tmp/appex.sh 'install'
```

## 升内核开启bbr
```bash
# 秋水逸冰大佬的脚本
wget --no-check-certificate https://github.com/teddysun/across/raw/master/bbr.sh && chmod +x bbr.sh && ./bbr.sh
# 手动
# 升内核
rpm --import https://www.elrepo.org/RPM-GPG-KEY-elrepo.org
rpm -Uvh http://www.elrepo.org/elrepo-release-7.0-3.el7.elrepo.noarch.rpm
yum --enablerepo=elrepo-kernel install kernel-ml -y
rpm -qa | grep kernel
# 选择默认启动内核
egrep ^menuentry /etc/grub2.cfg | cut -f 2 -d \'
grub2-set-default 0  # default 0 表示第一个内核设置为默认运行, 选择最新内核就对了
reboot
# 查看是否支持tcp_bbr
lsmod | grep bbr
# 手动开启bbr
modprobe tcp_bbr
echo "tcp_bbr" >> /etc/modules-load.d/modules.conf
echo "net.core.default_qdisc=fq" >> /etc/sysctl.conf
echo "net.ipv4.tcp_congestion_control=bbr" >> /etc/sysctl.conf
# 保存生效
sysctl -p
# 检查一下
sysctl net.ipv4.tcp_available_congestion_control
sysctl net.ipv4.tcp_congestion_control
```

## brook
设置小众代理软件brook，比ss简单些，很小众几乎不会被墙注意到
```bash
# 查看最新版本号
brook_ver=$(wget --no-check-certificate -qO- https://api.github.com/repos/txthinking/brook/releases | grep -o '"tag_name": ".*"' |head -n 1| sed 's/"//g' | sed 's/tag_name: //g') && echo ${brook_ver}
# 下载brook
wget -N --no-check-certificate "https://github.com/txthinking/brook/releases/download/${brook_ver}/brook"
chmod +x brook
cp brook /usr/bin/
# 后台运行
nohup brook servers -l ":12345 passwd" -l ":12346 passwd" -l ":12347 passwd" > /dev/null 2>&1 &
# 将上面代码加入rc.local，添加开机启动
chmod +x /etc/rc.d/rc.local
vi /etc/rc.local
```
### 设置firewall
```bash
#iptables暂时
iptables -I INPUT -m state --state NEW -m tcp -p tcp --dport port1 -j ACCEPT  #允许tcp端口
iptables -I INPUT -m state --state NEW -m udp -p udp --dport port1 -j ACCEPT  #允许udp端口
iptables -D INPUT -m state --state NEW -m tcp -p tcp --dport port1 -j ACCEPT  #关闭tcp端口
iptables -D INPUT -m state --state NEW -m udp -p udp --dport port1 -j ACCEPT  #关闭upd端口
iptables-save > /etc/sysconfig/iptables
#firewalld永久:推荐
firewall-cmd --zone=public --permanent --add-port=12345-12347/tcp
firewall-cmd --zone=public --permanent --add-port=12345-12347/udp
firewall-cmd --reload
```

## 参考

1. [\[锐速\] \[serverSpeeder\] \[lotServer\]](https://moeclub.org/2017/03/08/14/?v=622)
2. [CentOS6 和 CentOS7 一键更换内核，一键安装锐速 \[lotServer\]](https://www.zhangfangzhou.cn/lotserver.html)
3. [一个优秀的跨平台 Socks5 代理软件 —— Brook 服务端教程](https://doub.io/brook-jc1/)
4. [如何设置防火墙在 CentOS 7 使用 FirewallD](https://www.howtoing.com/how-to-set-up-a-firewall-using-firewalld-on-centos-7/)
5. [一键安装最新内核并开启 BBR 脚本](https://teddysun.com/489.html)
6. [开启 TCP BBR 拥塞控制算法](https://github.com/iMeiji/shadowsocks_install/wiki/%E5%BC%80%E5%90%AFTCP-BBR%E6%8B%A5%E5%A1%9E%E6%8E%A7%E5%88%B6%E7%AE%97%E6%B3%95)

---

## LNMP

### MariaDB

安装mariadb
```bash
yum install mariadb mariadb-server
```
启动mariadb
```bash
systemctl start mariadb
systemctl enable mariadb
```
安全安装
```bash
mysql_secure_installation
```
创建wordpress用户和数据库，并赋予权限
```bash
mysql -u root -p
CREATE USER wordpress@localhost IDENTIFIED BY "passwd";
create database wordpress;
GRANT ALL ON wordpress.* TO wordpress@localhost;
```
刷新
```bash
FLUSH PRIVILEGES;
exit
```

### Nginx
安装Nginx
```bash
yum install epel-release
yum -y install nginx
```
启动Nginx
```bash
systemctl start nginx
systemctl enable nginx
```
添加防火墙public，服务名:http
```bash
firewall-cmd --zone=public --permanent --add-service=http
```

### php7
使用webstatic源安装php7
```bash
rpm -ivh http://dl.fedoraproject.org/pub/epel/7/x86_64/Packages/e/epel-release-7-11.noarch.rpm
rpm -ivh https://mirror.webtatic.com/yum/el7/webtatic-release.rpm
yum install php70w php70w-common php70w-fpm php70w-opcache php70w-mysqlnd php70w-gd php70w-mbstring
```
编辑php.ini
```bash
vi /etc/php.ini
```
```ini
[...]
cgi.fix_pathinfo=0
upload_max_filesize = 8m;
post_max_size = 8m;
[...]
```

```bash
vi /etc/php-fpm.d/www.conf
```

```ini
[...]
listen = /var/run/php-fpm/php-fpm.sock
[...]
listen.owner = nobody
listen.group = nobody
[...]
user = nginx
group = nginx
[...]
```
启动服务
```bash
systemctl start php-fpm
systemctl enable php-fpm
```

### 配置Nginx

```bash
vi /etc/nginx/nginx.conf
```

```ini
[...]
worker_processes 4;
[...]
keepalive_timeout 2;
[...]

[...]
    server {
        listen 80;
        listen [::]:80 default_server;
        server_name _;
        root /usr/share/nginx/html;
        # 设置默认主页
        index index.php index.html index.htm;
        location / {
            try_files $uri $uri/ /index.php?$args;
        }
        # PHP脚本转发至PHP-FPM解析
        location ~ \.php$ {
            try_files $uri =404;
            fastcgi_pass unix:/var/run/php-fpm/php-fpm.sock;
            fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
            fastcgi_index index.php;
            include fastcgi_params;
        }
    }
[...]
```
测试Nginx配置，seccessful之后reload
```bash
nginx -t
systemctl reload nginx
systemctl reload php-fpm
```

### PHP TCP链接
先编辑php.ini
```bash
vi /etc/php-fpm.d/www.conf
```

```ini
[...]
;listen = /var/run/php-fpm/php-fpm.sock
listen = 127.0.0.1:9000
[...]
```

```bash
systemctl reload php-fpm
```
再编辑nginx.conf
```bash
vi /etc/nginx/nginx.conf
```
```ini
[...]
#fastcgi_pass unix:/var/run/php-fpm/php-fpm.sock;
fastcgi_pass 127.0.0.1:9000;
[...]
```
```bash
systemctl reload nginx
```

## ari2c rpc webui
```bash
yum -y install aria2 rtorrent
vi /etc/firewalld/services/example.xml
```
```xml
<?xml version="1.0" encoding="utf-8"?>
<service>
  <short>aria2c</short>
  <description>aria2c rpc</description>
  <port protocol="tcp" port="6800"/>
  <port protocol="udp" port="6800"/>
</service>
```
```bash
firewall-cmd --reload
firewall-cmd --get-services
firewall-cmd --zone=public --permanent --add-service=aria2c
```
编辑aria2c配置
```ini
## 文件保存相关 ##

# 文件的保存路径(可使用绝对路径或相对路径), 默认: 当前启动位置
dir=~/downloads
# 启用磁盘缓存, 0为禁用缓存, 需1.16以上版本, 默认:16M
#disk-cache=32M
# 文件预分配方式, 能有效降低磁盘碎片, 默认:prealloc
# 预分配所需时间: none < falloc ? trunc < prealloc
# falloc和trunc则需要文件系统和内核支持
# NTFS建议使用falloc, EXT3/4建议trunc, MAC 下需要注释此项
#file-allocation=none
# 断点续传
continue=true

## 下载连接相关 ##

# 最大同时下载任务数, 运行时可修改, 默认:5
#max-concurrent-downloads=5
# 同一服务器连接数, 添加时可指定, 默认:1
max-connection-per-server=5
# 最小文件分片大小, 添加时可指定, 取值范围1M -1024M, 默认:20M
# 假定size=10M, 文件为20MiB 则使用两个来源下载; 文件为15MiB 则使用一个来源下载
min-split-size=10M
# 单个任务最大线程数, 添加时可指定, 默认:5
#split=5
# 整体下载速度限制, 运行时可修改, 默认:0
#max-overall-download-limit=0
# 单个任务下载速度限制, 默认:0
#max-download-limit=0
# 整体上传速度限制, 运行时可修改, 默认:0
#max-overall-upload-limit=0
# 单个任务上传速度限制, 默认:0
#max-upload-limit=0
# 禁用IPv6, 默认:false
#disable-ipv6=true
# 连接超时时间, 默认:60
#timeout=60
# 最大重试次数, 设置为0表示不限制重试次数, 默认:5
#max-tries=5
# 设置重试等待的秒数, 默认:0
#retry-wait=0

## 进度保存相关 ##

# 从会话文件中读取下载任务
input-file=/etc/aria2/aria2.session
# 在Aria2退出时保存`错误/未完成`的下载任务到会话文件
save-session=/etc/aria2/aria2.session
# 定时保存会话, 0为退出时才保存, 需1.16.1以上版本, 默认:0
#save-session-interval=60

## RPC相关设置 ##

# 启用RPC, 默认:false
enable-rpc=true
# 允许所有来源, 默认:false
rpc-allow-origin-all=true
# 允许非外部访问, 默认:false
rpc-listen-all=true
# 事件轮询方式, 取值:[epoll, kqueue, port, poll, select], 不同系统默认值不同
#event-poll=select
# RPC监听端口, 端口被占用时可以修改, 默认:6800
#rpc-listen-port=6800
# 设置的RPC授权令牌, v1.18.4新增功能, 取代 --rpc-user 和 --rpc-passwd 选项
rpc-secret=jianren1231
# 设置的RPC访问用户名, 此选项新版已废弃, 建议改用 --rpc-secret 选项
#rpc-user=<USER>
# 设置的RPC访问密码, 此选项新版已废弃, 建议改用 --rpc-secret 选项
#rpc-passwd=<PASSWD>
# 是否启用 RPC 服务的 SSL/TLS 加密,
# 启用加密后 RPC 服务需要使用 https 或者 wss 协议连接
#rpc-secure=true
# 在 RPC 服务中启用 SSL/TLS 加密时的证书文件,
# 使用 PEM 格式时，您必须通过 --rpc-private-key 指定私钥
#rpc-certificate=/path/to/certificate.pem
# 在 RPC 服务中启用 SSL/TLS 加密时的私钥文件
#rpc-private-key=/path/to/certificate.key

## BT/PT下载相关 ##

# 当下载的是一个种子(以.torrent结尾)时, 自动开始BT任务, 默认:true
#follow-torrent=true
# BT监听端口, 当端口被屏蔽时使用, 默认:6881-6999
listen-port=51413
# 单个种子最大连接数, 默认:55
#bt-max-peers=55
# 打开DHT功能, PT需要禁用, 默认:true
enable-dht=false
# 打开IPv6 DHT功能, PT需要禁用
#enable-dht6=false
# DHT网络监听端口, 默认:6881-6999
#dht-listen-port=6881-6999
# 本地节点查找, PT需要禁用, 默认:false
#bt-enable-lpd=false
# 种子交换, PT需要禁用, 默认:true
enable-peer-exchange=false
# 每个种子限速, 对少种的PT很有用, 默认:50K
#bt-request-peer-speed-limit=50K
# 客户端伪装, PT需要
peer-id-prefix=-TR2770-
user-agent=Transmission/2.77
# 当种子的分享率达到这个数时, 自动停止做种, 0为一直做种, 默认:1.0
seed-ratio=1.0
# 强制保存会话, 即使任务已经完成, 默认:false
# 较新的版本开启后会在任务完成后依然保留.aria2文件
#force-save=false
# BT校验相关, 默认:true
#bt-hash-check-seed=true
# 继续之前的BT任务时, 无需再次校验, 默认:false
bt-seed-unverified=true
# 保存磁力链接元数据为种子文件(.torrent文件), 默认:false
bt-save-metadata=true
```
添加开机自启动
```bash
mkdir /etc/aria2
echo "touch /etc/aria2/aria2.session" > /etc/rc.d/rc.local
echo "aria2c --daemon" > /etc/rc.d/rc.local
aria2c --daemon
```

## rtorrent
```bash
yum -y install rtorrent
vi .rtorrent.rc
```
修改配置文件
```ini
#最小允许peer数
min_peers = 5
#最大允许peer数
max_peers = 500
#最大同时上传用户数
max_uploads = 20
#最大下载950k/s  光纤用户使用,adsl请酌情修改
download_rate = 0
#最大上传200k/s  光纤用户使用,adsl请酌情修改
upload_rate = 0

# throttle.up.rate = limited,52

#下载目录
directory = ~/downloads
#下载历史目录（此目录中包括下载进度信息和DHT节点缓存）
session = ~/downloads/.session
#（配置自动监视,把bt种子扔进～/Downloads/torrents目录就自动下载）
schedule = watch_directory,5,5,load_start="~/downloads/.torrents/*.torrent"
#（配置自动监视,把bt种子从～/Downloads/torrents目录拿走就自动停止下载）
schedule = untied_directory,5,5,stop_untied=
#硬盘空间低于100M就自动停止一切下载）
schedule = low_diskspace,5,60,close_low_diskspace=100M
#（在总上传量达到200M的情况下上传/下载率达到200%,或者在总上传量不足200M情况下上传/下载率达到2000%,则停止上传）
# schedule = ratio,60,60,"stop_on_ratio=200,200M,2000"

use_udp_trackers = yes

# Enable the default ratio group.
ratio.enable = yes

# Change the limits, the defaults should be sufficient.
ratio.min.set=100
ratio.max.set=200
ratio.upload.set=20M

#bt监听端口
port_range = 9400-9500
#随机从上面范围内选择端口
port_random = yes
######开启DHT######
dht = on
#DHT所用的UDP端口
dht_port = 9501   
#种子交换功能
peer_exchange = yes

#（上传缓存,每个种子10M,小内存用户请酌情修改）
# send_buffer_size = 10M
#（下载缓存,每个种子20M,小内存用户请酌情修改）
# receive_buffer_size = 20M
#(修改编码以避免中文乱码）
encoding_list=UTF-8
```

## 参考
1. [CentOS 7搭建LNMP教程](https://www.awaimai.com/671.html)
2. [wenui-aria2](https://github.com/ziahamza/webui-aria2)
3. [Aria2 & YAAW 使用说明](http://aria2c.com/usage.html)

---

因为一直吵架所以昨天应该写的推到了今天:sob:
## vsftp
### 安装
```bash
yum install vsftpd
```
### 编辑配置
```bash
vi /etc/vsftpd.conf
```
```ini
anonymous_enable=NO
local_enable=YES
write_enable=YES
local_umask=022
dirmessage_enable=YES
xferlog_enable=YES
connect_from_port_20=NO
listen_port=2121
ftp_data_port=2122
pasv_enable=YES
pasv_min_port=2123
pasv_max_port=2131
xferlog_std_format=YES
ascii_upload_enable=YES
ascii_download_enable=YES
#chroot_local_user=YES
#chroot_list_enable=YES
#chroot_list_file=/etc/vsftpd/chroot_list
ls_recurse_enable=YES
listen=YES
listen_ipv6=NO
pam_service_name=vsftpd
#userlist_enable=YES
#userlist_deny=NO
#userlist_file=/etc/vsftpd/user_list
tcp_wrappers=YES
```
### sftp配置
```bash
#查看vsftpd配置
egrep -vi '^#|^$' /etc/vsftpd/vsftpd.conf
#存放证书
mkdir -p /etc/vsftpd/ssl
mkdir -p /etc/vsftpd/ssl/private/
#生成证书
openssl req -x509 -nodes -days 720 -newkey rsa:2048 -keyout /etc/vsftpd/ssl/private/vsftpd.key -out /etc/vsftpd/ssl/vsftpd.pem
#证书设置为只读
chmod 400 /etc/vsftpd/ssl/vsftpd.pem
chmod 400 /etc/vsftpd/ssl/private/vsftpd.key
vi /etc/vsftpd/vsftpd.conf
```
编辑vsftpd.conf，时期支持ssl
```ini
ssl_enable=YES
allow_anon_ssl=NO
force_local_data_ssl=YES
force_local_logins_ssl=YES
ssl_tlsv1=YES
ssl_sslv2=NO
ssl_sslv3=NO
rsa_cert_file=/etc/vsftpd/ssl/vsftpd.pem
rsa_private_key_file=/etc/vsftpd/ssl/private/vsftpd.key
```
### 设置其他
设置防火墙和用户默认目录
```bash
echo "nginx" >> /etc/vsftpd/chroot_list
firewall-cmd --permanent --add-port=2121-2131/tcp
firewall-cmd --reload
systemctl enable vsftpd
systemctl start vsftpd
usermod --home /usr/share/nginx/html/wordpress/ nginx
```

## sshd
上线几天之后，发现每天都有数百甚至上千ssh -_-||
```nginx
# Authentication:
##限制用户必须在指定的时限内认证成功，0 表示无限制。默认值是 120 秒。

LoginGraceTime 2m
##LoginGraceTime用来设定如果用户登录失败，在切断连接前服务器需要等待的时间，单位为妙

PermitRootLogin yes
##PermitRootLogin用来设置能不能直接以超级用户ssh登录，root远程登录Linux很危险，建议注销或设置为no

StrictModes yes
##StrictModes用来设置ssh在接收登录请求之前是否检查用户根目录和rhosts文件的权限和所有权，建议开启
###建议使用默认值"yes"来预防可能出现的低级错误。

MaxAuthTries 6
##MathAuthTries用来设置登录最大尝试次数，仅仅开启此项，采用6次最大登陆次数设置

MaxSessions 10
##MaxSessions用来设置最大Session数量

RSAAuthentication yes
##RSAAuthentication用来设置是否开启RSA密钥验证，只针对SSH1

PubkeyAuthentication yes
##PubkeyAuthentication用来设置是否开启公钥验证，如果使用公钥验证的方式登录时，则设置为yes

AuthorizedKeysFile     .ssh/authorized_keys
##AuthorizedKeysFile用来设置公钥验证文件的路径，与PubkeyAuthentication配合使用,默认值是".ssh/authorized_keys"。
###该指令中可以使用下列根据连接时的实际情况进行展开的符号： %% 表示'%'、%h 表示用户的主目录、%u 表示该用户的用户名
####经过扩展之后的值必须要么是绝对路径，要么是相对于用户主目录的相对路径。
```

## 参考
1. [vsftpd配置文件详解](http://blog.51cto.com/yuanbin/108262)
2. [16.04.4 LTS VSFTP local_root doesn't work.](https://ubuntuforums.org/showthread.php?t=2390410)
3. [SSH远程登录配置文件sshd_config详解](https://blog.csdn.net/Field_Yang/article/details/51568861)

---

## SSL证书
使用[acme.sh](https://acme.sh)脚本给网站上SSL
### 获取脚本
```bash
wget -O - https://get.acme.sh | sh
```
然后重新加载bash
```bash
source ~/.bashrc
```
输入`acme.sh --help` 即可查看 acme.sh 的帮助命令
```bash
[root@arabidopsis ~]# acme.sh --help
https://github.com/Neilpang/acme.sh
v2.8.0
Usage: acme.sh  command ...[parameters]....
Commands:
  --help, -h               Show this help message.
  --version, -v            Show version info.
  --install                Install acme.sh to your system.
  --uninstall              Uninstall acme.sh, and uninstall the cron job.
  --upgrade                Upgrade acme.sh to the latest code from https://github.com/Neilpang/acme.sh.
  --issue                  Issue a cert.
  --signcsr                Issue a cert from an existing csr.
  --deploy                 Deploy the cert to your server.
  --install-cert           Install the issued cert to apache/nginx or any other server.
  --renew, -r              Renew a cert.
  --renew-all              Renew all the certs.
  --revoke                 Revoke a cert.
  --remove                 Remove the cert from list of certs known to acme.sh.
  --list                   List all the certs.
  --showcsr                Show the content of a csr.
  --install-cronjob        Install the cron job to renew certs, you don't need to call this. The 'install' command can automatically install the cron job.
  --uninstall-cronjob      Uninstall the cron job. The 'uninstall' command can do this automatically.
  --cron                   Run cron job to renew all the certs.
  --toPkcs                 Export the certificate and key to a pfx file.
  --toPkcs8                Convert to pkcs8 format.
  --update-account         Update account info.
  --register-account       Register account key.
  --deactivate-account     Deactivate the account.
  --create-account-key     Create an account private key, professional use.
  --create-domain-key      Create an domain private key, professional use.
  --createCSR, -ccsr       Create CSR , professional use.
  --deactivate             Deactivate the domain authz, professional use.

Parameters:
  --domain, -d   domain.tld         Specifies a domain, used to issue, renew or revoke etc.
  --challenge-alias domain.tld      The challenge domain alias for DNS alias mode: https://github.com/Neilpang/acme.sh/wiki/DNS-alias-mode
  --domain-alias domain.tld         The domain alias for DNS alias mode: https://github.com/Neilpang/acme.sh/wiki/DNS-alias-mode
  --force, -f                       Used to force to install or force to renew a cert immediately.
  --staging, --test                 Use staging server, just for test.
  --debug                           Output debug info.
  --output-insecure                 Output all the sensitive messages. By default all the credentials/sensitive messages are hidden from the output/debug/log for secure.
  --webroot, -w  /path/to/webroot   Specifies the web root folder for web root mode.
  --standalone                      Use standalone mode.
  --stateless                       Use stateless mode, see: https://github.com/Neilpang/acme.sh/wiki/Stateless-Mode
  --apache                          Use apache mode.
  --dns [dns_cf|dns_dp|dns_cx|/path/to/api/file]   Use dns mode or dns api.
  --dnssleep  [120]                  The time in seconds to wait for all the txt records to take effect in dns api mode. Default 120 seconds.

  --keylength, -k [2048]            Specifies the domain key length: 2048, 3072, 4096, 8192 or ec-256, ec-384.
  --accountkeylength, -ak [2048]    Specifies the account key length.
  --log    [/path/to/logfile]       Specifies the log file. The default is: "/root/.acme.sh/acme.sh.log" if you don't give a file path here.
  --log-level 1|2                   Specifies the log level, default is 1.
  --syslog [0|3|6|7]                Syslog level, 0: disable syslog, 3: error, 6: info, 7: debug.

  These parameters are to install the cert to nginx/apache or anyother server after issue/renew a cert:

  --cert-file                       After issue/renew, the cert will be copied to this path.
  --key-file                        After issue/renew, the key will be copied to this path.
  --ca-file                         After issue/renew, the intermediate cert will be copied to this path.
  --fullchain-file                  After issue/renew, the fullchain cert will be copied to this path.

  --reloadcmd "service nginx reload" After issue/renew, it's used to reload the server.

  --server SERVER                   ACME Directory Resource URI. (default: https://acme-v01.api.letsencrypt.org/directory)
  --accountconf                     Specifies a customized account config file.
  --home                            Specifies the home dir for acme.sh .
  --cert-home                       Specifies the home dir to save all the certs, only valid for '--install' command.
  --config-home                     Specifies the home dir to save all the configurations.
  --useragent                       Specifies the user agent string. it will be saved for future use too.
  --accountemail                    Specifies the account email, only valid for the '--install' and '--update-account' command.
  --accountkey                      Specifies the account key path, only valid for the '--install' command.
  --days                            Specifies the days to renew the cert when using '--issue' command. The max value is 60 days.
  --httpport                        Specifies the standalone listening port. Only valid if the server is behind a reverse proxy or load balancer.
  --local-address                   Specifies the standalone/tls server listening address, in case you have multiple ip addresses.
  --listraw                         Only used for '--list' command, list the certs in raw format.
  --stopRenewOnError, -se           Only valid for '--renew-all' command. Stop if one cert has error in renewal.
  --insecure                        Do not check the server certificate, in some devices, the api server's certificate may not be trusted.
  --ca-bundle                       Specifies the path to the CA certificate bundle to verify api server's certificate.
  --ca-path                         Specifies directory containing CA certificates in PEM format, used by wget or curl.
  --nocron                          Only valid for '--install' command, which means: do not install the default cron job. In this case, the certs will not be renewed automatically.
  --no-color                        Do not output color text.
  --force-color                     Force output of color text. Useful for non-interactive use with the aha tool for HTML E-Mails.
  --ecc                             Specifies to use the ECC cert. Valid for '--install-cert', '--renew', '--revoke', '--toPkcs' and '--createCSR'
  --csr                             Specifies the input csr.
  --pre-hook                        Command to be run before obtaining any certificates.
  --post-hook                       Command to be run after attempting to obtain/renew certificates. No matter the obtain/renew is success or failed.
  --renew-hook                      Command to be run once for each successfully renewed certificate.
  --deploy-hook                     The hook file to deploy cert
  --ocsp-must-staple, --ocsp        Generate ocsp must Staple extension.
  --always-force-new-domain-key     Generate new domain key when renewal. Otherwise, the domain key is not changed by default.
  --auto-upgrade   [0|1]            Valid for '--upgrade' command, indicating whether to upgrade automatically in future.
  --listen-v4                       Force standalone/tls server to listen at ipv4.
  --listen-v6                       Force standalone/tls server to listen at ipv6.
  --openssl-bin                     Specifies a custom openssl bin location.
  --use-wget                        Force to use wget, if you have both curl and wget installed.
  --yes-I-know-dns-manual-mode-enough-go-ahead-please  Force to use dns manual mode: https://github.com/Neilpang/acme.sh/wiki/dns-manual-mode
  --branch, -b                      Only valid for '--upgrade' command, specifies the branch name to upgrade to.
```
### 自动更新
```bash
acme.sh --auto-upgrade
```
### 获取证书
#### 添加[CAA](https://en.wikipedia.org/wiki/DNS_Certification_Authority_Authorization)
我使用[Couldflare](https://www.cloudflare.com)，直接添加`0 issue "letsencrypt.org"`记录
#### 单机模式
再没有web服务器的情况下
```bash
yum -y install socat
acme.sh --issue --standalone -d arabidopsis.space -d www.arabidopsis.space
```
#### 在线模式

存在web服务器的情况下

1. 创建一个目录，用来让`acme.sh`访问

```bash
mkdir -p /usr/share/nginx/html/letsencrypt/
chown nginx:nginx /usr/share/nginx/html/letsencrypt/
chmod 400 /usr/share/nginx/html/letsencrypt/
```
2. 修改nginx配置文件

```bash
vi /etc/nginx/nginx.conf
```

然后添加修改为如下

```ini
    server {
        listen       80 default_server;
        listen       [::]:80 default_server;
        server_name  www.arabidopsis.space;
        root         /usr/share/nginx/html/wp/;
        index index.php index.html index.htm;
   
        # Load configuration files for the default server block.
        # include /etc/nginx/default.d/*.conf;
   
        location /.well-known/acme-challenge {
        root /usr/share/nginx/html/letsencrypt;
   	}
   
	location / {
		# First attempt to serve request as file, then
		# as directory, then fall back to displaying a 404.
#           try_files $uri $uri/ /index.php?$args;
		return 301 https://$host$request_uri;
	    }

#        error_page 404 /404.html;
#            location = /40x.html {
#        }

#        error_page 500 502 503 504 /50x.html;
#            location = /50x.html {
#        }

#    location ~ \.php$ {
#            try_files $uri =404;
#            #fastcgi_pass unix:/var/run/php-fpm/php-fpm.sock;
#            fastcgi_pass 127.0.0.1:9000;
#            fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
#            fastcgi_index index.php;
#            include fastcgi_params;
#        }
   }
```

然后重启nginx

```bash
nginx -t
nginx -s reload   #systemctl reload nginx
```

3. 获取证书

```bash
acme.sh --issue -d arabidopsis.space -d www.arabidopsis.space -w /usr/share/nginx/html/letsencrypt/ --log
```
4. 安装证书

```bash
mkdir -p /etc/nginx/ssl   #专门用来存放证书
acme.sh --install-cert -d arabidopsis.com \
--keyfile /etc/nginx/ssl/arabidopsis.space.key \
--fullchain-file /etc/nginx/ssl/arabidopsis.space.cert \
--reloadcmd "systemctl restart nginx"
```

5. 生成 DHE 参数文件 

```bash
openssl dhparam -out /etc/nginx/ssl/dhparam.pem 2048
```

6. 之后编辑nginx配置文件
```bash
vi /etc/nginx/nginx.conf
```
添加如下内容
```ini
# Settings for a TLS enabled server.
    server {
        listen       443 ssl http2 default_server;
        listen       [::]:443 ssl http2 default_server;
        server_name  arabidopsis.space;
        root         /usr/share/nginx/html/wp/;
		index index.php index.html index.htm;

		# 我们采用强大的迪菲-赫尔曼密钥交换，生成命令 openssl dhparam -out /etc/nginx/ssl/dhparam.pem 2048
		ssl_dhparam /etc/nginx/ssl/dhparam.pem;

		ssl_protocols TLSv1 TLSv1.1 TLSv1.2;
		ssl_ciphers 'ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-SHA256:ECDHE-RSA-AES128-SHA256:ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES256-SHA384:ECDHE-RSA-AES128-SHA:ECDHE-ECDSA-AES256-SHA384:ECDHE-ECDSA-AES256-SHA:ECDHE-RSA-AES256-SHA:DHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA:DHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA:ECDHE-ECDSA-DES-CBC3-SHA:ECDHE-RSA-DES-CBC3-SHA:EDH-RSA-DES-CBC3-SHA:AES128-GCM-SHA256:AES256-GCM-SHA384:AES128-SHA256:AES256-SHA256:AES128-SHA:AES256-SHA:DES-CBC3-SHA:!DSS';
		ssl_prefer_server_ciphers on;
		
		ssl_stapling on;#开启证书吊销状态检查

		ssl_session_cache shared:SSL:50m;
		ssl_session_timeout 1d;

		# 此处是证书文件
		ssl_certificate /etc/nginx/ssl/arabidopsis.space.crt;
		ssl_certificate_key /etc/nginx/ssl/arabidopsis.space.key;

        # Load configuration files for the default server block.
        include /etc/nginx/default.d/*.conf;

        location / {
			try_files $uri $uri/ /index.php?$args;
        }

		add_header Strict-Transport-Security "max-age=63072000; includeSubDomains; preload"; 
		add_header X-Frame-Options SAMEORIGIN;
		add_header X-Content-Type-Options nosniff;
		add_header X-XSS-Protection "1; mode=block";

		location ~ \.php$ {
            try_files $uri =404;
            #fastcgi_pass unix:/var/run/php-fpm/php-fpm.sock;
            fastcgi_pass 127.0.0.1:9000;
            fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
            fastcgi_index index.php;
            include fastcgi_params;
        }
		
        error_page 404 /404.html;
            location = /40x.html {
        }

        error_page 500 502 503 504 /50x.html;
            location = /50x.html {
        }
    }
```
或者SSLv3(即将被抛弃)
```ini
ssl_protocols SSLv3 TLSv1 TLSv1.1 TLSv1.2;
ssl_ciphers 'ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:DHE-DSS-AES128-GCM-SHA256:kEDH+AESGCM:ECDHE-RSA-AES128-SHA256:ECDHE-ECDSA-AES128-SHA256:ECDHE-RSA-AES128-SHA:ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES256-SHA384:ECDHE-ECDSA-AES256-SHA384:ECDHE-RSA-AES256-SHA:ECDHE-ECDSA-AES256-SHA:DHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA:DHE-DSS-AES128-SHA256:DHE-RSA-AES256-SHA256:DHE-DSS-AES256-SHA:DHE-RSA-AES256-SHA:ECDHE-RSA-DES-CBC3-SHA:ECDHE-ECDSA-DES-CBC3-SHA:EDH-RSA-DES-CBC3-SHA:AES128-GCM-SHA256:AES256-GCM-SHA384:AES128-SHA256:AES256-SHA256:AES128-SHA:AES256-SHA:AES:DES-CBC3-SHA:HIGH:SEED:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!RSAPSK:!aDH:!aECDH:!EDH-DSS-DES-CBC3-SHA:!KRB5-DES-CBC3-SHA:!SRP';
ssl_prefer_server_ciphers on;
```
或者TLSv1.2(坐等大多浏览器支持)
```bash
ssl_protocols TLSv1.2;
ssl_ciphers 'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-SHA384:ECDHE-RSA-AES256-SHA384:ECDHE-ECDSA-AES128-SHA256:ECDHE-RSA-AES128-SHA256';
ssl_prefer_server_ciphers on;
```
```bash
nginx -t && nginx -s reload
```

## 参考
1. 主要参考[Linux 下使用 acme.sh 配置 Lets Encrypt 免费 SSL 证书 + 通配符证书](https://sb.sb/blog/linux-acme-sh-lets-encrypt-ssl/)
2. [nginx增强SSL安全配置](https://mikemiao111.com/nginx%E5%A2%9E%E5%BC%BAhttps%E5%AE%89%E5%85%A8%E9%85%8D%E7%BD%AE/)
3. [给你的站点添加 DNS CAA 保护](https://segmentfault.com/a/1190000011097942)

---

## 睡眠不足了
一边写博客一边玩，结果到凌晨5点才睡觉，然后早晨7点半被喊醒因为手机没电了...
这一天就这样开始了
拖拖拉拉还是一直到十点钟才起床，有点不记得到底是醒着还是睡着了。收到瘸子信息说科三过了。
看到巨长手指甲，实在忍不了了，洗了澡剪了指甲。中间收到微信通知前几天买的地笼到货了，让瘸子取回来了。
## 约了下地笼
然后拆开看了下，果然比花鸟市场看到的好不少。于是约了晚上一块下地笼。
## 神奇的午餐
中午饭依靠昨晚上做的食物感觉很不错的样子，尝试了丝瓜肉汤和煮鹌鹑蛋，还将就吧...现在好饿啊...
姐姐又再群里发奇怪的东西...
## 修了一下午车
下午从1点开始继续修电瓶车，理清了不少东西
> - 仪表盘系统(大灯，电压，码表)
- 刹车开关
- USB充电线
- 灯光系统(前后转向灯，大灯等)

最后用AB胶粘了一些裂缝，然后把电瓶车装好了，剁手买了UT61E，USB车载充电线，大灯，刹车开关。
## 赶上了晚餐
一切都好了，想写一篇关于结构胶和螺丝胶的博客，看了一会之后，突然发现下课时间到了，还是差点没赶上花店碰面。
去了家乐福，买了额...各种食物，结账的小姐姐忘记了棒冰，于是需要再去一次。
回家的路上说下雨就赢对方的十个承诺，显然我赢了。
晚餐说到就当散伙饭吧，要被赶走。
没有帮忙出计算大比拼，一点点不同都会被认为无法生活在一起，我就是这么当真。
获得了神奇的T，谢谢
## 屋漏偏逢连夜雨
回家之后瘸子竟然去遛狗！我睡了一个小时。
十点钟出门，瘸子载着我，沿着星杭街一直骑到阳澄西湖。
经过了整条杨帆路，下好了地笼，据说台风要来了，湖面上浪很大，还好水不深，可屁股都湿了。
又穿过了整条跨澄路，到了阳澄中湖，踩好了几个点。
可就在回来的路上，瘸子把电瓶车骑到了花坛上，突然想起高中有一次，骑到花坛上然后自己飞了出去，于是借口请假偷懒，妈妈奶奶真疼我。
整个前车叉子应该都坏了，不能转向，额...白修了。还好人没事。折腾好久最终决定先放在游客中心，第二天过去修一下，可我一点把握也没有，只能现学现卖了，哈哈哈哈哈，我就是每次都这样。
感谢，我打到了车，师傅转了好大一个圈才找到一天没被景区限行堵住的路，接到了我们。瘸子再跑过去的时候，脚竟然被刺猬扎伤了，半夜的石子路上一只刺猬赫然出现在路中间，呵呵。
回到家，洗了澡，想赶快写完，可还是用了半个小时多了...睡了

---

三点十分雨下大了，不知道电瓶车那边还好吗，很担心。
