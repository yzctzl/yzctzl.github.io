---
title: "实例 X：某直播 App 抓包、登录与协议逆向分析"
date: 2021-08-29
tags: ["Android", "Reverse", "AV", "Fiddler"]
description: "记录对某聚合直播 App（实例 X）的完整逆向分析：涵盖 Fiddler 与模拟器抓包配置、DoH 动态域名解析、登录与 reCaptcha 校验流转、Java 层请求封装以及 WebSocket 房间消息机制。"
---

某头部聚合类直播 App（下称实例 X）更新频率较高，常规固定抓包脚本往往在短时间内失效，因此重点在于掌握「抓包现象 → 反推源码架构与状态机」的分析思路，以便在接口迭代时快速跟进。

本文记录在 Windows + 模拟器环境下对实例 X 的抓包环境搭建、DoH 动态域名下发、登录与 reCaptcha 校验、签名机制以及 WebSocket 房间消息流程的逆向分析。

环境与工具：

- Android 模拟器（如雷电模拟器）
- Fiddler / Burp Suite
- JADX / Source Insight

## 准备工作

### Fiddler

任务是创建一个端口为 `8888`、可以自动 HTTPS 解密的代理地址：

![Fiddler HTTPS 配置](./fiddler_https.png)

这一步在电脑端也需要安装证书。

![Fiddler Connections 配置](./fiddler_connections.png)

![Fiddler Gateway 配置](./fiddler_gateway.png)

将鼠标悬停在工具栏的 `Online` 图标上即可查看本机局域网 IP 地址。如果需要上游代理，直接设置 `socks5` 代理即可。

最新版 APK 已经把 HTTPS 升级到 TLS 1.2，如果回放时出现 `调用 SSPI 失败，请参见内部异常`，把 `tls1.2` 加入协议列表即可。

### 雷电模拟器

安装雷电模拟器之后，设置代理，然后使用自带浏览器访问代理并安装证书，如图：

![雷电模拟器 Wi-Fi 代理设置](./ld_proxy0.png)

![Fiddler Echo Service 证书下载页](./ld_proxy.png)

#### 在设备中安装证书

一般来说，这样设置就可以在 `Fiddler` 中抓到包了，但在 Android 高版本中常会遇到系统证书信任问题。

[Android 抓包指南](https://blog.csdn.net/CharlesSimonyi/article/details/90493122) 和 [APP 抓包大法（最全总结）](https://mp.weixin.qq.com/s/XoHb9uRHEgxeIs1laKuo1Q) 提供了几种方案，具体操作详见 [Android 逆向调试与抓包工具链配置](/posts/2021/android-debug-and-capture/)。

## 开始抓包

打开实例 X，依次操作各种动作：打开、登录、验证、浏览、刷新、翻页、观看、退出、榜单、自动登录等等。

如果无法连接到目标服务器，在上一步中配置使用系统代理或者 SOCKS5 代理；在 Burp Suite 中则在 `Upstream Proxy Servers` 中设置代理。

## 抓包分析

### 登录以前

在登录以前有四条重要的请求：

![登录前抓包请求列表](./prelogin.png)

下面分别查看各请求：

#### dns query

![DoH DNS 查询抓包](./dnsquery.png)

先看相关配置，里面包含了请求的 DNS：

```java title="com.example.live.BuildConfig"
package com.example.live;

public final class BuildConfig {
    public static final String APPLICATION_ID = "com.example.live.app";
    public static final String APPMONEY = "金币";
    public static final String APPNAME = "实例 X186";
    public static final String APP_CHANNEL = "spring";
    public static final String APP_SCHEME = "live1975212://com.example.live";
    public static final boolean BROTLI_ENABLED = true;
    public static final boolean BROTLI_WSS_ENABLED = true;
    public static final boolean BUGLY = false;
    public static final boolean BUGLY_GIT = false;
    public static final String BUILD_TYPE = "release";
    public static final boolean DEBUG = false;
    public static final String DEFAULT_DOMAIN = "https://api.example.com/OpenAPI/v1/";
    public static final String DEV_SERVER_HOST = "xazthg.com";
    public static final String DNS_DOMAIN = "_sd._tls.api.example.com";
    public static final String FLAVOR = "xiaokeai_player";
    public static final String GITHUB_DOMAIN = "/sskldjfoe0244/khuoijkl/master/.gitignore/local";
    public static final int VERSION_CODE = 422;
    public static final String VERSION_NAME = "1.9.9";
    public static final int dist = 0;
    public static final boolean isAnchor = false;
    public static final String issued = "lite";
    public static final int lob = 1;
    public static final int rid = 1;
}
```

再来看请求 DNS 的配置

```java title="com.example.live.data.repository.RetrofitApi.java"
package com.example.live.data.repository;

public interface RetrofitApi {
    public static final String APP_GITHUB_DOMAIN = "https://raw.githubusercontent.com/";
    public static final String CLOUDFLARE_DNS1_DOMAIN = "https://223.5.5.5";
    public static final String CLOUDFLARE_DNS2_DOMAIN = "https://doh.pub";
    public static final String CLOUDFLARE_DNS3_DOMAIN = "https://1.1.1.1";
    public static final String CLOUDFLARE_DNS4_DOMAIN = "https://1.0.0.1";
    public static final String CLOUDFLARE_DNS5_DOMAIN = "https://cloudflare-dns.com";
    public static final String KEY_API_DOMAIN_NAME = "api";
    public static final String KEY_DNS_RESOLVER_1 = "dns1";
    public static final String KEY_DNS_RESOLVER_2 = "dns2";
    public static final String KEY_DNS_RESOLVER_3 = "dns3";
    public static final String KEY_DNS_RESOLVER_4 = "dns4";
    public static final String KEY_DNS_RESOLVER_5 = "dns5";
    public static final String KEY_GITHUB_DOMAIN_NAME = "github";

    @Headers({"Domain-Name: dns1"})
    @GET("/resolve")
    Observable<ResponseBody> getAPI_DNS1(@Query("type") String str, @Query("name") String str2);

    @Headers({"Domain-Name: dns2"})
    @GET("/dns-query")
    Observable<ResponseBody> getAPI_DNS2(@Query("type") String str, @Query("name") String str2);

    @Headers({"Domain-Name: dns3"})
    @GET("/dns-query")
    Observable<ResponseBody> getAPI_DNS3(@Query("ct") String str, @Query("type") String str2, @Query("name") String str3);

    @Headers({"Domain-Name: dns4"})
    @GET("/dns-query")
    Observable<ResponseBody> getAPI_DNS4(@Query("ct") String str, @Query("type") String str2, @Query("name") String str3);

    @Headers({"Domain-Name: dns5"})
    @GET("/dns-query")
    Observable<ResponseBody> getAPI_DNS5(@Query("ct") String str, @Query("type") String str2, @Query("name") String str3);

}
```

#### appconfig

![getappconfig 抓包](./appconfig.png)

#### version

![getliteversion 抓包](./version.png)

#### 相关代码和处理逻辑

先来看整个 DNS 请求与动态域名解析实现：

```java title="com.example.live.presentation.ui.login.chackip.DnsResolutionService.java"
package com.example.live.presentation.ui.login.chackip;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.text.TextUtils;
import androidx.core.app.NotificationCompat;
import com.example.live.app.R;
import com.google.firebase.crashlytics.FirebaseCrashlytics;
import com.google.gson.Gson;
import com.lljjcoder.style.citylist.Toast.ToastUtils;
import com.example.live.BaseBeautyApplication;
import com.example.live.BuildConfig;
import com.example.live.data.bean.AdBean;
import com.example.live.data.bean.BaseResponse;
import com.example.live.data.bean.ConfigBean;
import com.example.live.data.bean.ConfigDnsBean;
import com.example.live.data.bean.DnsBean;
import com.example.live.data.bean.DohBean;
import com.example.live.data.repository.RetrofitApi;
import com.example.live.data.repository.RetrofitSource;
import com.example.live.data.repository.SourceFactory;
import com.example.live.data.websocket.SocketConstants;
import com.example.live.domain.LocalDataManager;
import com.example.live.presentation.ui.base.observer.BaseObserver;
import com.example.live.util.L;
import com.example.live.util.NetworkUtility;
import com.tao.admin.loglib.Logger;
import io.reactivex.Observer;
import io.reactivex.disposables.CompositeDisposable;
import io.reactivex.disposables.Disposable;
import java.io.IOException;
import java.util.Iterator;
import java.util.List;
import me.jessyan.retrofiturlmanager.RetrofitUrlManager;
import okhttp3.ResponseBody;

public class DnsResolutionService extends Service {
    public static final String ACTION_CHACKIPERROR = "com.example.live.presentation.ui.login.splash.action.CHACKIPERROR";
    public static final String ACTION_CHACKIPOK = "com.example.live.presentation.ui.login.splash.action.CHACKIPOK";
    public static final String ACTION_CHACKIPPROGRESS = "com.example.live.presentation.ui.login.splash.action.CHACKIPPROGRESS";
    public static final String ERR_INFO = "ERRINFO";
    private static final String HOST_NON_CHINA = "https://api.example.com";
    public static final String PRO_INFO = "PROINFO";
    private static final String STATIC_NON_CHINA = "https://static.example.com";
    private static final String TAG = "DnsResolutionService";
    private List<DnsBean.AnswerBean> dohAnswerBeans;
    private boolean isStartedInForegroundWithNotification;
    private final CompositeDisposable mCompositeSubscription = new CompositeDisposable();

    private String addEnd(int i) {
        return i != 0 ? i != 1 ? i != 2 ? "" : "..." : ".." : ".";
    }

    public IBinder onBind(Intent intent) {
        return null;
    }

    public static void startResolutionService(Context context) {
        Intent intent = new Intent(context, DnsResolutionService.class);
        if (Build.VERSION.SDK_INT >= 26) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public void onCreate() {
        startForegroundWithNotification();
        super.onCreate();
    }

    private void startForegroundWithNotification() {
        if (!this.isStartedInForegroundWithNotification) {
            NotificationCompat.Builder priority = new NotificationCompat.Builder(getApplicationContext(), Build.VERSION.SDK_INT >= 26 ? createNotificationChannel() : "").setOngoing(true).setSmallIcon(R.drawable.jpush_notif).setPriority(-2);
            if (Build.VERSION.SDK_INT >= 21) {
                priority.setCategory(NotificationCompat.CATEGORY_SERVICE);
            }
            startForeground(1, priority.build());
            this.isStartedInForegroundWithNotification = true;
        }
    }

    public int onStartCommand(Intent intent, int i, int i2) {
        startForegroundWithNotification();
        new Thread(new Runnable(intent) {
            /* class com.example.live.presentation.ui.login.chackip.$$Lambda$DnsResolutionService$Q0WAO4SpZg95Jh9MhPG42Es3q0 */
            public final /* synthetic */ Intent f$1;

            {
                this.f$1 = r2;
            }

            public final void run() {
                DnsResolutionService.this.lambda$onStartCommand$0$DnsResolutionService(this.f$1);
            }
        }).start();
        return super.onStartCommand(intent, i, i2);
    }

    /* access modifiers changed from: private */
    /* renamed from: onHandleIntent */
    public void lambda$onStartCommand$0$DnsResolutionService(Intent intent) {
        if (intent != null) {
            ConfigDnsBean dns = LocalDataManager.getInstance().getDns();
            boolean isGoogleApiAvailable = BaseBeautyApplication.isGoogleApiAvailable();
            String devServerApi = NetworkUtility.getDevServerApi();
            if (!TextUtils.isEmpty(devServerApi)) {
                L.d(TAG, "Dev Server, setting hardcoded api domain: " + devServerApi);
                dns.setHost(devServerApi);
                ping(dns);
            } else if (isGoogleApiAvailable) {
                L.d(TAG, "Not a Chinese Network, setting hardcoded api domain");
                dns.setHost(HOST_NON_CHINA);
                ping(dns);
            } else {
                L.d(TAG, "It's likely a Chinese Network, proceed with regular DOH");
                resolveDns(1);
            }
        }
    }

    private String createNotificationChannel() {
        NotificationChannel notificationChannel = new NotificationChannel("checkDns", "checkDns Service", 0);
        notificationChannel.setLightColor(-16776961);
        notificationChannel.setLockscreenVisibility(0);
        ((NotificationManager) getSystemService("notification")).createNotificationChannel(notificationChannel);
        return "checkDns";
    }

    private void ping(ConfigDnsBean configDnsBean) {
        sendCheckInfo(getString(R.string.status_connecting_to_server));
        L.i(TAG, "--ping-dns:" + configDnsBean.toString());
        String hostWithPort = configDnsBean.getHostWithPort();
        if (!hostWithPort.startsWith("http")) {
            hostWithPort = "https://" + hostWithPort;
        }
        L.i(TAG, "Ping domainUrl:" + hostWithPort);
        Logger.i(SocketConstants.EVENT_PING, hostWithPort);
        RetrofitUrlManager.getInstance().putDomain(RetrofitApi.KEY_API_DOMAIN_NAME, hostWithPort);
        SourceFactory.create().ping().subscribe(new BaseObserver<BaseResponse<String>>() {
            /* class com.example.live.presentation.ui.login.chackip.DnsResolutionService.AnonymousClass1 */

            @Override // com.example.live.presentation.ui.base.observer.RootObserver, com.example.live.presentation.ui.base.observer.BaseObserver, io.reactivex.Observer
            public void onComplete() {
                super.onComplete();
                L.i(DnsResolutionService.TAG, "ping--onCompleted:");
            }

            @Override // com.example.live.presentation.ui.base.observer.RootObserver, com.example.live.presentation.ui.base.observer.BaseObserver, io.reactivex.Observer
            public void onError(Throwable th) {
                super.onError(th);
                FirebaseCrashlytics.getInstance().recordException(th);
                L.i(DnsResolutionService.TAG, "ping--onError:" + th.toString());
                Logger.e(SocketConstants.EVENT_PING, th.getMessage());
                DnsResolutionService.this.processNextDohAnswer();
            }

            /* access modifiers changed from: protected */
            @Override // com.example.live.presentation.ui.base.observer.RootObserver
            public void onDataFailure(BaseResponse<String> baseResponse) {
                super.onDataFailure(baseResponse);
                Logger.e(SocketConstants.EVENT_PING, "data failure");
                DnsResolutionService.this.processNextDohAnswer();
            }

            @Override // com.example.live.presentation.ui.base.observer.RootObserver
            public void onSuccess(BaseResponse<String> baseResponse) {
                L.i(DnsResolutionService.TAG, "ping--onNext:" + baseResponse);
                if (baseResponse.getMsg().contains("ok")) {
                    Logger.i(SocketConstants.EVENT_PING, "ok");
                    DnsResolutionService.this.getAppConfig();
                    return;
                }
                DnsResolutionService.this.processNextDohAnswer();
            }
        });
    }

    /* access modifiers changed from: private */
    /* access modifiers changed from: public */
    private void resolveDns(final int i) {
        L.i(TAG, "--------------------dns-----------------");
        L.i(TAG, "Resolving DNS. Attempt " + i + ", Host: " + BuildConfig.DNS_DOMAIN);
        SourceFactory.create(true).getApiDns(BuildConfig.DNS_DOMAIN, i).subscribe(new Observer<ResponseBody>() {
            /* class com.example.live.presentation.ui.login.chackip.DnsResolutionService.AnonymousClass2 */
            private Disposable disposable;

            @Override // io.reactivex.Observer
            public void onSubscribe(Disposable disposable2) {
                this.disposable = disposable2;
            }

            @Override // io.reactivex.Observer
            public void onComplete() {
                L.i(DnsResolutionService.TAG, "onCompleted--dns1");
                Disposable disposable2 = this.disposable;
                if (disposable2 != null && !disposable2.isDisposed()) {
                    this.disposable.dispose();
                }
            }

            @Override // io.reactivex.Observer
            public void onError(Throwable th) {
                FirebaseCrashlytics.getInstance().recordException(th);
                Disposable disposable2 = this.disposable;
                if (disposable2 != null && !disposable2.isDisposed()) {
                    this.disposable.dispose();
                }
                L.e(DnsResolutionService.TAG, "onError--dns1", th);
                Logger.e("httpdns", th.getMessage());
                if (!(th instanceof IllegalArgumentException) || !RetrofitSource.ILLEGAL_DNS_ATTEMPT.equals(th.getMessage())) {
                    DnsResolutionService.this.resolveDns(i + 1);
                    return;
                }
                L.i(DnsResolutionService.TAG, "Couldnt connect to Cloudflare. Giving up with error...");
                DnsResolutionService.this.giveUp();
            }

            public void onNext(ResponseBody responseBody) {
                try {
                    String string = responseBody.string();
                    L.i(DnsResolutionService.TAG, "responseBody-dns1:" + string);
                    if (i != 1) {
                        DnsResolutionService.this.dohAnswerBeans = ((DnsBean) new Gson().fromJson(string, DnsBean.class)).getAnswer();
                    } else {
                        L.d(DnsResolutionService.TAG, "Requested Extra DOH");
                        DohBean dohBean = (DohBean) new Gson().fromJson(string, DohBean.class);
                        DnsBean dnsBean = new DnsBean();
                        DohBean.QuestionBean question = dohBean.getQuestion();
                        dnsBean.setAnswer(dohBean.getAnswer());
                        DnsBean.QuestionBean questionBean = new DnsBean.QuestionBean();
                        questionBean.setName(question.getName());
                        questionBean.setType(question.getType());
                        dnsBean.addQuestion(questionBean);
                        L.d(DnsResolutionService.TAG, "DNS to Proceed: " + dnsBean);
                        DnsResolutionService.this.dohAnswerBeans = dnsBean.getAnswer();
                    }
                    DnsResolutionService.this.processNextDohAnswer();
                } catch (IOException e) {
                    Logger.i("httpdns", e.getMessage());
                    DnsResolutionService.this.processNextDohAnswer();
                }
            }
        });
    }

    /* access modifiers changed from: private */
    /* access modifiers changed from: public */
    private void processNextDohAnswer() {
        ConfigDnsBean dns = LocalDataManager.getInstance().getDns();
        String host = dns.getHost();
        List<DnsBean.AnswerBean> list = this.dohAnswerBeans;
        if (list == null || list.isEmpty()) {
            L.i(TAG, "All DoH Answers are unsuccessful. Giving up with error...");
            giveUp();
            return;
        }
        Iterator<DnsBean.AnswerBean> it = this.dohAnswerBeans.iterator();
        while (true) {
            if (!it.hasNext()) {
                break;
            }
            DnsBean.AnswerBean next = it.next();
            int type = next.getType();
            if (type == 33) {
                String[] split = next.getData().split(" ");
                String str = split[split.length - 1];
                String str2 = split[split.length - 2];
                L.i(TAG, "DoH HOST:" + str);
                L.i(TAG, "DoH PORT:" + str2);
                dns.setHost(str);
                if (NetworkUtility.isValidIP(str)) {
                    dns.setIp(str);
                }
                dns.setPort(Integer.valueOf(Integer.parseInt(str2)));
                this.dohAnswerBeans.remove(next);
            } else {
                L.d(TAG, "Beans empty or type incorrect. Type: " + type);
            }
        }
        LocalDataManager.getInstance().setDns(dns);
        Logger.i("httpdns", host + "-->" + dns.getHost());
        L.i(TAG, "Process Next DoH answer: " + host + "-->" + dns.getHost());
        ping(dns);
    }

    /* access modifiers changed from: private */
    /* access modifiers changed from: public */
    private void giveUp() {
        LocalDataManager.getInstance().setDns(null);
        sendCheckError(getString(R.string.status_network_config_dns_not_found));
        stop();
    }

    /* access modifiers changed from: private */
    /* access modifiers changed from: public */
    private void getAppConfig() {
        sendCheckInfo(getString(R.string.status_loading_network_config));
        L.i(TAG, "Try loading app config...");
        SourceFactory.create().getAppConfig().subscribe(new BaseObserver<BaseResponse<ConfigBean>>() {
            /* class com.example.live.presentation.ui.login.chackip.DnsResolutionService.AnonymousClass3 */

            /* access modifiers changed from: protected */
            @Override // com.example.live.presentation.ui.base.observer.RootObserver
            public void onDataFailure(BaseResponse<ConfigBean> baseResponse) {
                super.onDataFailure(baseResponse);
                Logger.i("app", "data failure");
                ToastUtils.showLongToast(DnsResolutionService.this, baseResponse.getMsg());
                DnsResolutionService.this.processNextDohAnswer();
            }

            @Override // com.example.live.presentation.ui.base.observer.RootObserver, com.example.live.presentation.ui.base.observer.BaseObserver, io.reactivex.Observer
            public void onError(Throwable th) {
                super.onError(th);
                Logger.i("app", th.getMessage());
                DnsResolutionService.this.processNextDohAnswer();
            }

            @Override // com.example.live.presentation.ui.base.observer.RootObserver
            public void onSuccess(BaseResponse<ConfigBean> baseResponse) {
                L.i(DnsResolutionService.TAG, "AppConfig:" + baseResponse.toString());
                DnsResolutionService dnsResolutionService = DnsResolutionService.this;
                dnsResolutionService.sendCheckInfo(dnsResolutionService.getString(R.string.status_network_config_success));
                DnsResolutionService.this.updateConfigInCache(baseResponse.getData());
                L.i("app", "ok");
                DnsResolutionService.this.sendCheckOk();
            }
        });
    }

    public static ConfigBean handleOutOfChinaHost(ConfigBean configBean) {
        boolean isGoogleApiAvailable = BaseBeautyApplication.isGoogleApiAvailable();
        String devServerApi = NetworkUtility.getDevServerApi();
        if (!TextUtils.isEmpty(devServerApi)) {
            configBean.getHost().setApi(devServerApi);
            configBean.getHost().setStaticX(NetworkUtility.getDevServerStaticX());
            configBean.getHost().setWeb(NetworkUtility.getDevServerWeb());
            configBean.getHost().setWebsocket(NetworkUtility.getDevServerSocket());
        } else if (isGoogleApiAvailable) {
            configBean.getHost().setApi(HOST_NON_CHINA);
            configBean.getHost().setStaticX(STATIC_NON_CHINA);
            configBean.getHost().setWeb(HOST_NON_CHINA);
            configBean.getHost().setWebsocket(HOST_NON_CHINA);
        }
        return configBean;
    }

    private static void overwriteWithSrv(ConfigBean configBean) {
        String host = LocalDataManager.getInstance().getDns().getHost();
        if (!host.startsWith("http")) {
            host = "https://" + host;
        }
        configBean.getHost().setWeb(host);
    }

    /* access modifiers changed from: private */
    /* access modifiers changed from: public */
    private void updateConfigInCache(ConfigBean configBean) {
        SourceFactory.resetImgAndWebCachedAddress();
        LocalDataManager.getInstance().setConfig(handleOutOfChinaHost(configBean));
        ConfigDnsBean dns = LocalDataManager.getInstance().getDns();
        ConfigBean.HostBean host = configBean.getHost();
        if (host != null) {
            String api = host.getApi();
            String web = host.getWeb();
            if (api == null || api.isEmpty()) {
                api = web;
            }
            String authority = Uri.parse(api).getAuthority();
            if (BaseBeautyApplication.isGoogleApiAvailable() || !TextUtils.isEmpty(NetworkUtility.getDevServerApi())) {
                dns.setHost(authority);
                if (NetworkUtility.isValidIP(authority)) {
                    dns.setIp(authority);
                }
            }
        }
        ConfigBean.CustomerServiceBean customerService = configBean.getCustomerService();
        if (customerService != null && !TextUtils.isEmpty(customerService.getContactUrl())) {
            dns.setContactUs(customerService.getContactUrl());
        }
        LocalDataManager.getInstance().setDns(dns);
        AdBean splash = configBean.getSplash();
        if (splash == null || splash.getImageUrl() == null) {
            LocalDataManager.getInstance().setAdbean(null);
        } else {
            LocalDataManager.getInstance().setAdbean(splash);
        }
    }

    public void onDestroy() {
        super.onDestroy();
        L.i(TAG, "-onDestroy-");
        this.mCompositeSubscription.clear();
        this.mCompositeSubscription.dispose();
    }

    /* access modifiers changed from: protected */
    public void addSubscription(Disposable disposable) {
        this.mCompositeSubscription.add(disposable);
    }

    /* access modifiers changed from: private */
    /* access modifiers changed from: public */
    private void sendCheckOk() {
        sendBroadcast(new Intent(ACTION_CHACKIPOK));
        stop();
    }

    private void sendCheckError(String str) {
        Intent intent = new Intent(ACTION_CHACKIPERROR);
        intent.putExtra(ERR_INFO, str);
        sendBroadcast(intent);
    }

    /* access modifiers changed from: private */
    /* access modifiers changed from: public */
    private void sendCheckInfo(String str) {
        Intent intent = new Intent(ACTION_CHACKIPPROGRESS);
        intent.putExtra(PRO_INFO, str);
        sendBroadcast(intent);
    }

    private void stop() {
        new Handler(Looper.getMainLooper()).postDelayed(new Runnable() {
            /* class com.example.live.presentation.ui.login.chackip.$$Lambda$DnsResolutionService$PYDhat3d_f5Q9WEl7j1fg9gSrU */

            public final void run() {
                DnsResolutionService.this.lambda$stop$1$DnsResolutionService();
            }
        }, 100);
    }

    public /* synthetic */ void lambda$stop$1$DnsResolutionService() {
        stopForeground(true);
        stopSelf();
    }
}

```

### 登录操作

这是最麻烦、也是最重要的一步，用到了 [Google reCaptcha](https://developer.android.com/training/safetynet/recaptcha.html)。

下面先看一下抓包结果：由于 Fiddler 在抓取 `https://www.recaptcha.net` 时存在兼容问题，改用 Burp Suite Pro 抓包：

![登录与 reCaptcha 完整抓包序列](./loginpackage.png)

#### 尝试登录

点击登录以后，首先直接尝试登录：

![初次尝试登录抓包](./trylogin.png)

返回结果表示登录失败（`code: 2`），此时需要启动 reCaptcha 进行验证。

#### reCaptcha

![reCaptcha 请求抓包](./recaptcha_0.png)

直接看对应的客户端实现代码：

```java title="com.example.live.presentation.ui.login.RecaptchaDialog.java"
public final class RecaptchaDialog extends DialogFragment {
    private final String RECAPTCHA_DOMAIN = "https://recaptcha.example.com";
    private final String RECAPTCHA_SITE_KEY = "6LeXnSEaAAAAAEk76L9441V8E7bI64jXNxV6SO2U";
    private HashMap _$_findViewCache;
    private RecaptchaListener listener;
    public AVLoadingIndicatorView progress;
    
    @Override // androidx.fragment.app.Fragment
    public void onViewCreated(View view, Bundle bundle) {
        AssetManager assets;
        Intrinsics.checkParameterIsNotNull(view, "view");
        super.onViewCreated(view, bundle);
        View findViewById = view.findViewById(R.id.progress);
        Intrinsics.checkExpressionValueIsNotNull(findViewById, "view.findViewById(R.id.progress)");
        AVLoadingIndicatorView aVLoadingIndicatorView = (AVLoadingIndicatorView) findViewById;
        this.progress = aVLoadingIndicatorView;
        if (aVLoadingIndicatorView == null) {
            Intrinsics.throwUninitializedPropertyAccessException(NotificationCompat.CATEGORY_PROGRESS);
        }
        aVLoadingIndicatorView.setVisibility(0);
        WebView webView = (WebView) view.findViewById(R.id.webview);
        webView.setBackgroundColor(0);
        Intrinsics.checkExpressionValueIsNotNull(webView, "webView");
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        webView.addJavascriptInterface(new BridgeWebViewClass(), BridgeWebViewClass.class.getSimpleName());
        FragmentActivity activity = getActivity();
        String stringFromStream = stringFromStream((activity == null || (assets = activity.getAssets()) == null) ? null : assets.open("recaptcha.html"));
        webView.loadDataWithBaseURL(this.RECAPTCHA_DOMAIN, stringFromStream != null ? StringsKt.replace$default(stringFromStream, "%site_key%", this.RECAPTCHA_SITE_KEY, false, 4, (Object) null) : null, "text/html", "utf-8", null);
    }
```

可以看到主要是 `RecaptchaDialog` 中的数据结构和方法的最后一行代码，再来看一下 `recaptcha.html`

```html title="recaptcha.html"
<html>
<head>
    <meta name="viewport" content="width=device-width" />
    <script type="text/javascript">
      var onloadCallback = function() {
        grecaptcha.render('html_element', {
          'sitekey' : '%site_key%',
          callback: function(token) {
            BridgeWebViewClass.onSuccess(token);
          },
          "expired-callback": function() {
           BridgeWebViewClass.expiredError();
          },
          "error-callback": function() {
           BridgeWebViewClass.onError();
          }
        });
        BridgeWebViewClass.onLoaded();
      };
    </script>
</head>
<body id="body">
<div id="html_element"></div>
<script src="https://www.recaptcha.net/recaptcha/api.js?onload=onloadCallback&render=explicit" async defer></script>
</body>
</html>
```

这是一个很典型的 reCaptcha 模板，不过这种 `loadDataWithBaseURL()` 的加载方式会使得请求带上特定的 `Referer`。

#### 登录成功

获取到了 reCaptcha 的 token 以后，再次尝试登录：

![携带 reCaptcha Token 登录成功抓包](./login.png)

终于返回了密文响应。

#### 解密

下面分析密文是如何解密的。想要了解这个过程，首先要懂 [RxJava](https://github.com/ReactiveX/RxJava) 和 [RxBinding](https://github.com/JakeWharton/RxBinding)，可参考 [RxJava 详细教程](https://blog.csdn.net/carson_ho/category_7227390.html)。

最初误入的分支（仅作排错记录）：

```java title="com.example.live.presentation.p225ui.login.LoginPresenter.java" {3-5}
//public class LoginPresenter extends BasePresenter<LoginUiInterface> {
    public void login(String str, String str2) {
        this.loginManager.login(str, str2, null).subscribeOn(Schedulers.m10974io())
		.observeOn(AndroidSchedulers.mainThread())
		.subscribe(new BaseObserver<BaseResponse<LoginInfoAll>>(getUiInterface()) {
            /* class com.example.live.presentation.p225ui.login.LoginPresenter.C41902 */

            @Override // com.example.live.presentation.p225ui.base.observer.RootObserver
            public void onSuccess(BaseResponse<LoginInfoAll> baseResponse) {
                LocalDataManager.getInstance().setToken(baseResponse.getData().getToken());
                String jwtToken = baseResponse.getData().getJwtToken();
                C4835L.m9623d(LoginPresenter.TAG, "Saving JWT: " + jwtToken);
                LocalDataManager.getInstance().setJwtToken(jwtToken);
                LocalDataManager.getInstance().saveUserInfo(baseResponse.getData().getUser());
                JPushInterface.setAlias(LoginPresenter.this.context, 666, baseResponse.getData().getUser().getId());
            }
        });
    }
//}
```

看到上面代码中高亮的部分，完成了`login`请求和解密的过程。先看请求：

```java
//public class LoginManager {
    public Observable<Response<String>> login(String str, String str2, String str3) {
        return SourceFactory.create().login(new Gson().toJson(new LoginBean(str, str2, str3)));
    }
//}
//public class SourceFactory {
    public static ISource create(boolean z) {
        if (z) {
            if (sourceDoh == null) {
                synchronized (SourceFactory.class) {
                    if (sourceDoh == null) {
                        sourceDoh = new RetrofitSource(true);
                    }
                }
            }
            return sourceDoh;
        }
        if (source == null) {
            synchronized (SourceFactory.class) {
                if (source == null) {
                    source = new RetrofitSource(false);
                }
            }
        }
        return source;
    }
//}
//public class RetrofitSource implements ISource {
    private RetrofitApi api;
	
    @Override // com.example.live.data.repository.ISource
    public Observable<Response<String>> login(String str, String str2) {
        return this.api.login(str, str2);
    }

    @Override // com.example.live.data.repository.ISource
    public Observable<Response<String>> login(String str) {
        return this.api.login(str);
    }
//}
//public interface RetrofitApi {
    @Headers({"Domain-Name: api"})
    @POST("user/login")
    Observable<Response<String>> login(@Body String str);

    @Headers({"Domain-Name: api"})
    @POST("user/login")
    Observable<Response<String>> login(@Query("username") String str, @Query("password") String str2);
//}
```

正确的分析流程应该是从 `AdLoginPresenter` 再看 `ThirdPartLogin`，这样才会触发 `reCaptcha`。

再看观察者是如何解密的：

```java title="com.example.live.presentation.p225ui.base.observer.BaseObserver.java"
public abstract class BaseObserver<E extends BaseResponse> extends RootObserver<E> {
    private E decode_tiger(String str) throws Exception {
        Type type = ((ParameterizedType) getClass().getGenericSuperclass()).getActualTypeArguments()[0];
        String str2 = this.TAGG;
        C4835L.m9629i(str2, "decode:--jsontype:" + type.toString());
        Gson gson = new Gson();
        String trim = AES.aesdecrypt_tiger(str).trim();
        E e = (E) ((BaseResponse) gson.fromJson(trim, type));
        String str3 = this.TAGG;
        C4835L.m9629i(str3, "decode-tiger:" + trim);
        return e;
    }

    private E decode_tiger2(String str) throws Exception {
        Type type = ((ParameterizedType) getClass().getGenericSuperclass()).getActualTypeArguments()[0];
        String str2 = this.TAGG;
        C4835L.m9629i(str2, "decode:--jsontype:" + type.toString());
        Gson gson = new Gson();
        String trim = AES.aesdecrypt_tiger2(str).trim();
        E e = (E) ((BaseResponse) gson.fromJson(trim, type));
        String str3 = this.TAGG;
        C4835L.m9629i(str3, "decode-tiger2:" + trim);
        return e;
    }

    public void onNext(Response<String> response) {
        BaseResponse baseResponse;
        String str = response.headers().get("x-content-puzzle");
        if (response.code() == 200 && str != null) {
            str.hashCode();
            char c = 65535;
            switch (str.hashCode()) {
                case -873846957:
                    if (str.equals("tiger2")) {
                        c = 0;
                        break;
                    }
                    break;
                case 3059425:
                    if (str.equals("cola")) {
                        c = 1;
                        break;
                    }
                    break;
                case 106432986:
                    if (str.equals("panda")) {
                        c = 2;
                        break;
                    }
                    break;
                case 110358719:
                    if (str.equals("tiger")) {
                        c = 3;
                        break;
                    }
                    break;
            }
            baseResponse = null;
            switch (c) {
                case 0:
                    C4835L.m9629i(this.TAGG, "decode-tiger:");
                    try {
                        baseResponse = decode_tiger2(response.body());
                        break;
                    } catch (Exception e) {
                        e.printStackTrace();
                        String str2 = this.TAGG;
                        C4835L.m9625e(str2, "decode失败:" + response.headers() + "--" + response.body());
                        break;
                    }
                case 1:
                    C4835L.m9629i(this.TAGG, "decode-cala:");
                    Type type = ((ParameterizedType) getClass().getGenericSuperclass()).getActualTypeArguments()[0];
                    String str3 = this.TAGG;
                    C4835L.m9629i(str3, "decode-cala:--jsontype:" + type.toString());
                    String str4 = "";
                    try {
                        Gson gson = new Gson();
                        str4 = response.body().trim();
                        baseResponse = (BaseResponse) gson.fromJson(str4, type);
                    } catch (Exception e2) {
                        String httpUrl = response.raw().request().url().toString();
                        C4835L.m9626e("BaseObserver", "Error parsing JSON. From " + httpUrl + " | Body: " + str4, e2);
                    }
                    String str5 = this.TAGG;
                    C4835L.m9629i(str5, "decode-cola:" + str4);
                    break;
                case 2:
                    C4835L.m9629i(this.TAGG, "decode-panda:");
                    try {
                        baseResponse = decode(response.body());
                        break;
                    } catch (Exception e3) {
                        e3.printStackTrace();
                        String str6 = this.TAGG;
                        C4835L.m9625e(str6, "decode失败:" + response.body().length() + "--" + response.headers() + "--" + response.body());
                        return;
                    }
                case 3:
                    C4835L.m9629i(this.TAGG, "decode-tiger:");
                    try {
                        baseResponse = decode_tiger(response.body());
                        break;
                    } catch (Exception e4) {
                        e4.printStackTrace();
                        String str7 = this.TAGG;
                        C4835L.m9625e(str7, "decode失败:" + response.headers() + "--" + response.body());
                        break;
                    }
                default:
                    baseResponse = new BaseResponse();
                    baseResponse.setCode(1);
                    baseResponse.setMsg("数据解析异常");
                    baseResponse.setData("数据解析异常");
                    break;
            }
        } else {
            try {
                C4835L.m9629i(this.TAGG, "decode-headles=null:");
                Type type2 = ((ParameterizedType) getClass().getGenericSuperclass()).getActualTypeArguments()[0];
                String str8 = this.TAGG;
                C4835L.m9629i(str8, "decode-headles=null:--jsontype:" + type2.toString());
                Gson gson2 = new Gson();
                String trim = response.body().trim();
                baseResponse = (BaseResponse) gson2.fromJson(trim, type2);
                String str9 = this.TAGG;
                C4835L.m9629i(str9, "decode-headles=null:" + trim);
            } catch (Exception unused) {
                baseResponse = new BaseResponse();
                baseResponse.setCode(1);
                baseResponse.setMsg("服务器异常:" + response.code());
                baseResponse.setData("服务器异常:" + response.code());
            }
        }
        if (baseResponse != null && response.raw().code() == 401) {
            baseResponse.setCode(BaseResponse.RESULT_CODE_TOKEN_EXPIRED);
        }
        onNext2(baseResponse);
    }
}
```

```java title="com.example.live.presentation.p225ui.base.observer.RootObserver.java"
public abstract class RootObserver<E extends BaseResponse> implements Observer<Response<String>> {
    public E decode(String str) throws Exception {
        Type type = ((ParameterizedType) getClass().getGenericSuperclass()).getActualTypeArguments()[0];
        String asMd5 = JwtUtil.asMd5(LocalDataManager.getInstance().getJwtToken());
        String str2 = this.TAGG;
        C4835L.m9629i(str2, "decode:--jsontype:" + type.toString() + ", key:" + asMd5 + ", encoded:" + str);
        String trim = AES.aesdecrypt(str, asMd5).trim();
        E e = (E) ((BaseResponse) new Gson().fromJson(trim, type));
        String str3 = this.TAGG;
        StringBuilder sb = new StringBuilder();
        sb.append("decode-json:");
        sb.append(trim);
        C4835L.m9629i(str3, sb.toString());
        return e;
    }
```

通过上面一段，发现一个有意思的东西，`jwtToken` 也就是请求头中的 `Security` 的 `md5` 值就是 `token`。

原来就是响应头中的 `x-content-puzzle` 起到了判断如何解密的作用。下面来看一下 `AES.java`

```java title="com.example.live.util.AES.java"
    public static String aesdecrypt(String str, String str2) {
        L.e("AES", "Decode AES. key:" + str2 + "--secret:" + str2.substring(0, 16) + "--vector:" + str2.substring(str2.length() - 16));
        try {
            byte[] decode = Base64.decode(str, 0);
            return new String(decrypt2(CIPHERMODEPADDING, new SecretKeySpec(str2.substring(0, 16).getBytes("ASCII"), "AES"), new IvParameterSpec(str2.substring(str2.length() - 16).getBytes()), decode));
        } catch (Exception e) {
            e.printStackTrace();
            return "{code=1,msg=\"\u6570\u636e\u89e3\u6790\u5931\u8d25\"}";
        }
    }
    public static String aesdecrypt_tiger(String str) throws Exception {
        try {
            byte[] decode = Base64.decode(str, 0);
            byte[] decrypt2 = decrypt2(CIPHERMODEPADDING, new SecretKeySpec("7#0apwZ0zg*a932y".getBytes("ASCII"), "AES"), new IvParameterSpec("6v2cOih#uL2rmBj^".getBytes()), decode);
            if (decrypt2 == null) {
                return "";
            }
            return new String(decrypt2);
        } catch (Exception e) {
            e.printStackTrace();
            return "{code=1,msg=\"\u6570\u636e\u89e3\u6790\u5931\u8d25\"}";
        }
    }

    public static String aesdecrypt_tiger2(String str) throws Exception {
        try {
            byte[] decode = Base64.decode(str, 0);
            byte[] decrypt2 = decrypt2(CIPHERMODEPADDING, new SecretKeySpec("xW.uc8LUi.x7@k!p".getBytes("ASCII"), "AES"), new IvParameterSpec("Nz_zu4*xT8-8Z4ve".getBytes()), decode);
            if (decrypt2 == null) {
                return "";
            }
            return new String(decrypt2);
        } catch (Exception e) {
            e.printStackTrace();
            return "{code=1,msg=\"\u6570\u636e\u89e3\u6790\u5931\u8d25\"}";
        }
    }
```

#### 解密脚本示例

```python
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives import padding
from cryptography.hazmat.backends import default_backend
from base64 import b64decode, b64encode

backend = default_backend()
padder = padding.PKCS7(128).padder()
unpadder = padding.PKCS7(128).unpadder()

# targer2
#key = b'xW.uc8LUi.x7@k!p'
#iv  = b'Nz_zu4*xT8-8Z4ve'
# panda
token = b'70a78b081e58074c51a7f6141d261f93'
key = token[:16]
iv  = token[16:]
# targer
#key = b'7#0apwZ0zg*a932y'
#iv  = b'6v2cOih#uL2rmBj^'

cipher = Cipher(algorithms.AES(key), modes.CBC(iv), backend=backend)
# encryptor = cipher.encryptor()
# ct = encryptor.update(data) + encryptor.finalize()
# ct_out = b64encode(ct)
# print(ct_out)

ct = b64decode(b'')
decryptor = cipher.decryptor()
plain = decryptor.update(ct) + decryptor.finalize()
plain = unpadder.update(plain) + unpadder.finalize()
print(plain)
```

### Site Map

Burp Suite 有个非常好用的功能叫站点地图（Site Map），当完成各项操作之后会自动整理出服务端 API 树，排查接口非常方便：

![Burp Suite Site Map](./sitemap.png)

### WebSocket

实例 X 的众多实时操作都是通过 WebSocket 实现的。双击 Fiddler Session 列表中的 WS 会话即可开启 WebSocket 面板查看消息：

![Fiddler WebSocket 抓包日志](./fidlerwslog.png)

抓包结果显示客户端发给服务器的都是明文 JSON，而服务器返回的是二进制十六进制数据。

排查源码入口，定位到 `com.example.live.data.websocket.WebSocketService` 类：

#### WebSocketService

```java title="com.example.live.data.websocket.WebSocketService.java"
public class WebSocketService extends Service {
	private static WsManager websocket;
	
	@Override  // android.app.Service
    public void onCreate() {
        super.onCreate();
        L.i("WebSocketService", "----- onCreate -----");
        String v0 = LocalDataManager.getInstance().getJwtToken();
        if(v0 != null && !v0.equals("")) {
            this.SOCKET_URL = "wss://" + LocalDataManager.getInstance().getDns().getHostWithPort() + "/ws?jwt_token=" + v0 + "&ver=" + "1.9.9";
            this.initSocket();
        }
    }
	
	private void initSocket() {
        Class v0 = WebSocketService.class;
        synchronized(v0) {
            WsManager v1_1 = WebSocketService.websocket;
            int v3 = v1_1 == null || !WebSocketService.socketConnected && !WebSocketService.socketConnecting ? 0 : 1;
            if(v3 != 0) {
                v1_1.setWsStatusListener(this.mWsStatusListener);
                this.startBindUser();
                return;
            }
            OkHttpClient v1_2 = this.getOkHttpClient();
            WsManager v1_3 = new com.example.live.data.websocket.wsmanager.WsManager.Builder(BeautyLiveApplication.getContextInstance()).wsUrl(this.SOCKET_URL).needReconnect(true).client(v1_2).build();
            WebSocketService.websocket = v1_3;
            v1_3.startConnect();
            WebSocketService.socketConnecting = true;
            WebSocketService.websocket.setWsStatusListener(this.mWsStatusListener);
            return;
        }
    }
	
	public WebSocketService() {
        this.mWsStatusListener = new WsStatusListener() {			
	        @Override  // com.example.live.data.websocket.wsmanager.listener.WsStatusListener
            public void onMessage(String arg3) {
                super.onMessage(arg3);
                L.i("WebSocketService_OK", "--onTextMessage-收到的原始数据:" + arg3);
                WebSocketService.this.dispatchMessage(arg3);
            }

            @Override  // com.example.live.data.websocket.wsmanager.listener.WsStatusListener
            public void onMessage(ByteString arg1) {
                super.onMessage(arg1);
            }
        }
	}
	
	// dispatchMessage() 是一个复杂的消息处理函数
}
```

#### WsManager

下面的代码可以看到，当收到二进制消息时会先解压再转为 JSON：

```java title="com.example.live.data.websocket.wsmanager.WsManager.java"
public class WsManager implements IWsManager {
	public WsManager(Builder arg4) {
		this.mWebSocketListener = new WebSocketListener() {
			private String extractJsonDecompression(byte[] arg5) {
                ByteArrayInputStream v0 = new ByteArrayInputStream(arg5);
                StringBuilder v5 = new StringBuilder();
                try {
                    BufferedReader v1 = new BufferedReader(new InputStreamReader(new BrotliInputStream(v0)));
                    while(true) {
                        String v0_1 = v1.readLine();
                        if(v0_1 == null) {
                            break;
                        }

                        v5.append(v0_1);
                    }
                }
                catch(IOException unused_ex) {
                    return null;
                }

                return v5.toString();
            }
			
			@Override  // okhttp3.WebSocketListener
            public void onMessage(WebSocket arg2, String arg3) {
                if(WsManager.this.wsStatusListener != null) {
                    if(Looper.myLooper() != Looper.getMainLooper()) {
                        WsManager.this.wsMainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                WsManager.this.wsStatusListener.onMessage(arg3);
                            }
                        });
                        return;
                    }

                    WsManager.this.wsStatusListener.onMessage(arg3);
                }
            }

            @Override  // okhttp3.WebSocketListener
            public void onMessage(WebSocket arg3, ByteString arg4) {
                String v3 = this.extractJsonDecompression(Hex.decodeHex(arg4.hex()));
                if(WsManager.this.wsStatusListener != null) {
                    if(Looper.myLooper() != Looper.getMainLooper()) {
                        WsManager.this.wsMainHandler.post(() -> this.sendMessageBytesOrText(v3, arg4));
                        return;
                    }

                    this.sendMessageBytesOrText(v3, arg4);
                }
            }
		}
	}
}
```

#### BrotliInputStream

解压的具体实现采用的是 `brotli` 压缩算法：

```java title="org.brotli.dec.BrotliInputStream.java"
public class BrotliInputStream extends InputStream {
	public BrotliInputStream(InputStream arg3) throws IOException {
        this(arg3, 0x4000, null);
    }

    public BrotliInputStream(InputStream arg2, int arg3) throws IOException {
        this(arg2, arg3, null);
    }

    public BrotliInputStream(InputStream arg2, int arg3, byte[] arg4) throws IOException {
        State v0 = new State();
        this.state = v0;
        if(arg3 > 0) {
            if(arg2 != null) {
                this.buffer = new byte[arg3];
                this.remainingBufferBytes = 0;
                this.bufferOffset = 0;
                try {
                    State.setInput(v0, arg2);
                }
                catch(BrotliRuntimeException v2) {
                    throw new IOException("Brotli decoder initialization failed", v2);
                }

                if(arg4 != null) {
                    Decode.setCustomDictionary(v0, arg4);
                }

                return;
            }

            throw new IllegalArgumentException("source is null");
        }

        throw new IllegalArgumentException("Bad buffer size:" + arg3);
    }
}
```

#### Python 解压示例

```python
import brotli
import codecs
import json
from base64 import b64decode

log = open('../log.txt', 'r')
dlog = open('delog.txt', 'w')
bcomp = log.readline()

while(bcomp != ''):
    b64 = codecs.encode(codecs.decode(bcomp[:-1],'hex'), 'base64')
    dj = brotli.decompress(b64decode(b64))
    dj = json.dumps(json.loads(dj), sort_keys=True, indent=4, separators=(',', ': '))
    dlog.writelines(dj)
    dlog.write(',')
    bcomp = log.readline()

log.close()
dlog.close()
```

### 权限校验小结

原本推测 `dispatchMessage()` 会涉及房间权限判定，但进一步分析后确认它仅负责分发 WebSocket 消息；付费与房间权限校验由服务端控制，客户端层面并无直接绕过点。
