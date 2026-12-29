---
title: "实例 M：某直播 App 签名与拉流协议逆向分析"
date: 2021-07-01
tags: ["Android", "Reverse", "AV"]
description: "对某小型 Android 直播应用（实例 M）的 Fiddler 抓包与反编译分析，拆解服务器配置拉取、MD5 sign 签名、auth_key 校验、登录态维护及播放地址获取流程。"
---

记录对某小型直播 App（下称实例 M）的抓包与协议逆向分析过程，其核心网络与签名逻辑集中在 `com.example.live` 包内。

该应用对设备信息与权限的采集较多，且未做强加固，可直接通过 Fiddler 抓取 HTTP 请求并配合反编译分析。

## 请求服务器配置

这个比较简单：

```java title="com.example.live.phonelive.BuildConfig.java"
public static final String[] getway_ARRAY = {"http://gateway1.example.com:16888", "http://gateway2.example.com", "http://gateway3.example.com"};
```

三选一即可，请求时加上路径 `/config.json`，返回 JSON 如下（其中 `"2"` 为 API 接口地址）：

```json
{"app":{"1":["https://lottery-api.example.com","https://lt.example.com","https://web-lt.example.com"],"2":["https://lv.example.com","https://web-lv.example.com"],"3":["http://upload.example.com"]}}
```

## 登录

使用验证码登录，首先需要调用验证码接口：

```http
POST https://lv.example.com/api/public/?auth_key=<TIMESTAMP>-<DEVICE_ID>-0-<MD5_SIGN>&service=Login.getCode HTTP/1.1
Accept-Language: zh-CN,zh;q=0.8
User-Agent: okhttp-okgo/jeasonlzy
Content-Type: application/x-www-form-urlencoded
Content-Length: 71
Host: lv.example.com
Connection: Keep-Alive
Accept-Encoding: gzip

version=1.23.0&mobile=<REDACTED_PHONE>&sign=<MD5_SIGN>
```

观察请求链接，其中 `/api/public/` 是固定的，最后的 `service` 对应具体服务接口，在 `com.example.live.main.http.MainHttpUtil` 中有详细定义：

```java title="com.example.live.main.http.MainHttpUtil.java"
package com.example.live.main.http;

import android.content.Context;
import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONObject;
import com.lzy.okgo.cache.CacheEntity;
import com.lzy.okgo.request.PostRequest;
import com.example.live.common.CommonAppConfig;
import com.example.live.common.Constants;
import com.example.live.common.bean.GoodsBean;
import com.example.live.common.bean.UserBean;
import com.example.live.common.http.HttpCallback;
import com.example.live.common.http.HttpClient;
import com.example.live.common.http.JsonBean;
import com.example.live.common.interfaces.CommonCallback;
import com.example.live.common.utils.MD5Util;
import com.example.live.common.utils.SpUtil;
import com.example.live.luckylottery.api.ApiCallBack;
import com.example.live.luckylottery.api.ApiManager;
import com.example.live.luckylottery.api.ApiServer;
import com.example.live.luckylottery.data.request.UserInfoRequest;
import com.example.live.luckylottery.data.response.UserInfoResponse;
import com.example.live.luckylottery.manager.UserManager;
import com.example.live.luckylottery.p105ui.activity.Setting;
import com.example.live.main.activity.MainActivity;
import com.example.live.main.activity.callbackext;
import com.example.live.main.bean.CaptchaBean;
import com.example.live.p102im.utils.ImMessageUtil;
import com.example.live.p102im.utils.ImPushUtil;
import com.tencent.bugly.crashreport.CrashReport;
import com.tencent.ijk.media.player.IjkMediaMeta;
import com.umeng.analytics.MobclickAgent;
import java.io.File;
import p015cn.jiguang.net.HttpUtils;
import p176io.rong.common.LibStorageUtils;
import retrofit2.Response;

public class MainHttpUtil {
    private static final String DEVICE = "android";
    private static final String SALT = "<REDACTED_SALT>";
    private static Context m_Context;
    private static String savetjason;

    public static void setconext(Context context) {
        m_Context = context;
    }

    public static void cancel(String str) {
        HttpClient.getInstance().cancel(str);
    }

    public static void login(String str, String str2, String str3, String str4, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.userLogin", "setLoginInfo", 40000, false, false, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("reg_code", str, new boolean[0])).params("user_login", str2, new boolean[0])).params("user_pass", str3, new boolean[0])).params("code", str3, new boolean[0])).params("pushid", ImPushUtil.getInstance().getPushID(), new boolean[0])).params(IjkMediaMeta.IJKM_KEY_TYPE, str4, new boolean[0])).params("source", DEVICE, new boolean[0])).execute(httpCallback);
        }
    }

    public static void loginByThird(String str, String str2, String str3, String str4, HttpCallback httpCallback) {
        String md5 = MD5Util.getMD5("openid=" + str + HttpUtils.PARAMETERS_SEPARATOR + SALT);
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.userLoginByThird", "loginByThird", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("openid", str, new boolean[0])).params("nicename", str2, new boolean[0])).params(Constants.AVATAR, str3, new boolean[0])).params(IjkMediaMeta.IJKM_KEY_TYPE, str4, new boolean[0])).params("source", DEVICE, new boolean[0])).params("sign", md5, new boolean[0])).params("pushid", ImPushUtil.getInstance().getPushID(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void requestBonus(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.Bonus", "requestBonus", false, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void getBonus(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getBonus", "getBonus", false, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void setDistribut(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.setDistribut", "setDistribut", false, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("code", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getHot(int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.getHot", "getHot", true, httpCallback);
        if (post != null) {
            ((PostRequest) post.params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getFollow(int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.getFollow", "getFollow", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getNear(int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.getNearby", "getNear", false, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("lng", CommonAppConfig.getInstance().getLng(), new boolean[0])).params("lat", CommonAppConfig.getInstance().getLat(), new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void profitList(String str, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.profitList", "profitList", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params(IjkMediaMeta.IJKM_KEY_TYPE, str, new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void consumeList(String str, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.consumeList", "consumeList", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params(IjkMediaMeta.IJKM_KEY_TYPE, str, new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getBaseInfo(final String str, String str2, String str3, final CommonCallback<UserBean> commonCallback) {
        savetjason = str;
        C36621 r0 = new HttpCallback() {
            /* class com.example.live.main.http.MainHttpUtil.C36621 */

            @Override // com.example.live.common.http.HttpCallback
            public void onSuccess(int i, String str, String[] strArr) {
                if (i == 0 && strArr.length > 0) {
                    JSONObject parseObject = JSON.parseObject(strArr[0]);
                    JSONObject parseObject2 = JSON.parseObject(str);
                    UserBean userBean = (UserBean) JSON.toJavaObject(parseObject, UserBean.class);
                    CrashReport.setUserId(MainHttpUtil.m_Context, userBean.getId());
                    CommonAppConfig.getInstance().setUserBean(userBean);
                    CommonAppConfig.getInstance().setUserItemList(parseObject2.getString("list"));
                    CommonAppConfig.getInstance().setUserItemList2(parseObject.getString("list"));
                    SpUtil.getInstance().setStringValue(SpUtil.USER_INFO, str);
                    UserInfoRequest userInfoRequest = new UserInfoRequest();
                    userInfoRequest.setMethod("users_userinfo");
                    C36631 r9 = new ApiCallBack<UserInfoResponse>(MainHttpUtil.m_Context, userInfoRequest, userInfoRequest.data.flag) {
                        /* class com.example.live.main.http.MainHttpUtil.C36621.C36631 */

                        public void onSuccess(UserInfoResponse userInfoResponse) {
                            UserManager.getInstance(MainHttpUtil.m_Context).setUser(((UserInfoResponse.Data) userInfoResponse.data).userinfo);
                        }

                        @Override // com.example.live.luckylottery.api.ApiCallBack
                        public void onError(Response<UserInfoResponse> response, int i, String str) {
                            MainHttpUtil.logout();
                        }

                        @Override // com.example.live.luckylottery.api.ApiCallBack
                        public void onFail(Throwable th) {
                            MainHttpUtil.logout();
                        }
                    };
                    ApiServer apiServer = (ApiServer) ApiManager.getInstance(MainHttpUtil.m_Context, new callbackext()).create(ApiServer.class, false, userInfoRequest, userInfoRequest.data.flag, r9);
                    if (apiServer != null) {
                        apiServer.getUserInfo(userInfoRequest).enqueue(r9);
                    }
                    CommonCallback commonCallback = commonCallback;
                    if (commonCallback != null) {
                        commonCallback.callback(userBean);
                    }
                }
            }

            @Override // com.example.live.common.http.HttpCallback
            public void onError() {
                CommonCallback commonCallback = commonCallback;
                if (commonCallback != null) {
                    commonCallback.callback(null);
                }
            }
        };
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getBaseInfo", "getBaseInfo", true, (HttpCallback) r0);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", str2, new boolean[0])).params("token", str3, new boolean[0])).execute(r0);
        }
    }

    /* access modifiers changed from: private */
    public static void logout() {
        CommonAppConfig.getInstance().clearLoginInfo();
        ImMessageUtil.getInstance().logoutImClient();
        ImPushUtil.getInstance().logout();
        MobclickAgent.onProfileSignOff();
        CommonAppConfig.getInstance().setLoginfalg(false);
        MainActivity.forward();
        new Setting().logout(m_Context);
    }

    public static void getBaseInfo(String str, String str2, final CommonCallback<UserBean> commonCallback) {
        C36642 r0 = new HttpCallback() {
            /* class com.example.live.main.http.MainHttpUtil.C36642 */

            @Override // com.example.live.common.http.HttpCallback
            public void onSuccess(int i, String str, String[] strArr) {
                if (i == 0 && strArr.length > 0) {
                    JSONObject parseObject = JSON.parseObject(strArr[0]);
                    JSON.parseObject(MainHttpUtil.savetjason);
                    UserBean userBean = (UserBean) JSON.toJavaObject(parseObject, UserBean.class);
                    CrashReport.setUserId(MainHttpUtil.m_Context, userBean.getId());
                    CommonAppConfig.getInstance().setUserBean(userBean);
                    SpUtil.getInstance().setStringValue(SpUtil.USER_INFO, MainHttpUtil.savetjason);
                    CommonCallback commonCallback = commonCallback;
                    if (commonCallback != null) {
                        commonCallback.callback(userBean);
                    }
                }
            }

            @Override // com.example.live.common.http.HttpCallback
            public void onError() {
                CommonCallback commonCallback = commonCallback;
                if (commonCallback != null) {
                    commonCallback.callback(null);
                }
            }
        };
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getBaseInfo", "getBaseInfo", true, (HttpCallback) r0);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", str, new boolean[0])).params("token", str2, new boolean[0])).execute(r0);
        }
    }

    public static void getBaseInfo(CommonCallback<UserBean> commonCallback) {
        getBaseInfo(CommonAppConfig.getInstance().getUid(), CommonAppConfig.getInstance().getToken(), commonCallback);
    }

    public static void getUserHome(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getUserHome", "getUserHome", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("touid", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void setBlack(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.setBlack", "setBlack", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("touid", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getSettingList(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getPerSetting", "getSettingList", true, httpCallback);
        if (post != null) {
            post.execute(httpCallback);
        }
    }

    public static void search(String str, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.search", "search", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params(CacheEntity.KEY, str, new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getFollowList(String str, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getFollowsList", "getFollowList", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("touid", str, new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getFansList(String str, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getFansList", "getFansList", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("touid", str, new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void updateAvatar(File file, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.updateAvatar", "updateAvatar", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.isMultipart(true)).params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params(LibStorageUtils.FILE, file)).execute(httpCallback);
        }
    }

    public static void updateFields(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.updateFields", "updateFields", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("fields", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getProfit(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.getProfit", "getProfit", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void getCashAccountList(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.GetUserAccountList", "GetUserAccountList", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void addCashAccount(String str, String str2, String str3, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.SetUserAccount", "addCashAccount", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("account", str, new boolean[0])).params("name", str2, new boolean[0])).params("account_bank", str3, new boolean[0])).params(IjkMediaMeta.IJKM_KEY_TYPE, i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void deleteCashAccount(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.delUserAccount", "deleteCashAccount", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("id", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void doCash(String str, String str2, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.setCash", "doCash", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("cashvote", str, new boolean[0])).params("accountid", str2, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getClassLive(int i, int i2, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.getClassLive", "getClassLive", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("liveclassid", i, new boolean[0])).params("p", i2, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getMyImpress(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.GetMyLabel", "getMyImpress", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void getRecommend(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.getRecommend", "getRecommend", true, httpCallback);
        if (post != null) {
            ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void recommendFollow(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Home.attentRecommend", "recommendFollow", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("touid", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getRegisterCode(String str, HttpCallback httpCallback) {
        String md5 = MD5Util.getMD5("mobile=" + str + HttpUtils.PARAMETERS_SEPARATOR + SALT);
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.getCode", "getRegisterCode", 40000, false, true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params(Constants.MOB_MOBILE, str, new boolean[0])).params("sign", md5, new boolean[0])).execute(httpCallback);
        }
    }

    public static void register(String str, String str2, String str3, String str4, String str5, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.userReg", "register", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("reg_code", str, new boolean[0])).params("user_login", str2, new boolean[0])).params("user_pass", str3, new boolean[0])).params("user_pass2", str4, new boolean[0])).params("code", str5, new boolean[0])).params("source", DEVICE, new boolean[0])).execute(httpCallback);
        }
    }

    public static void register(String str, String str2, String str3, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.userReg", "register", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("reg_code", str, new boolean[0])).params("user_login", str2, new boolean[0])).params("code", str3, new boolean[0])).params("source", DEVICE, new boolean[0])).execute(httpCallback);
        }
    }

    public static void findPwd(String str, String str2, String str3, String str4, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.userFindPass", "findPwd", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("user_login", str, new boolean[0])).params("user_pass", str2, new boolean[0])).params("user_pass2", str3, new boolean[0])).params("code", str4, new boolean[0])).execute(httpCallback);
        }
    }

    public static void modifyPwd(String str, String str2, String str3, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.updatePass", "modifyPwd", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("oldpass", str, new boolean[0])).params("pass", str2, new boolean[0])).params("pass2", str3, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getFindPwdCode(String str, HttpCallback httpCallback) {
        String md5 = MD5Util.getMD5("mobile=" + str + HttpUtils.PARAMETERS_SEPARATOR + SALT);
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.getForgetCode", "getFindPwdCode", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params(Constants.MOB_MOBILE, str, new boolean[0])).params("sign", md5, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getQrCode(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Agent.getCode", "getQrCode", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void getShop(int i, String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Shop.GetShop", "Shop.GetShop", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("p", i, new boolean[0])).params("touid", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getShopInfo(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Shop.getShopInfo", "Shop.GetShop_info", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("touid", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void setGoods(int i, GoodsBean goodsBean, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Shop.SetGoods", " Shop.SetGoods", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params(IjkMediaMeta.IJKM_KEY_TYPE, i, new boolean[0])).params("name", goodsBean.getName(), new boolean[0])).params("href", goodsBean.getLink(), new boolean[0])).params("thumb", goodsBean.getThumb(), new boolean[0])).params("old_price", goodsBean.getPriceOrigin(), new boolean[0])).params("price", goodsBean.getPriceNow(), new boolean[0])).params("des", goodsBean.getDes(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void getRecommentGoods(String str, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Shop.GetRecomment", "Shop.GetRecomment", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("touid", str, new boolean[0])).params("p", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void upGoodsStatus(String str, int i, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Shop.UpStatus", "Shop.UpStatus", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("goodsid", str, new boolean[0])).params("status", i, new boolean[0])).execute(httpCallback);
        }
    }

    public static void delGoods(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Shop.DelGoods", "Shop.UpStatus", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("goodsid", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getApplets(String str, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Shop.GetApplets", "Shop.GetApplets", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).params("id", str, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getNNickNamePee(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post(MainHttpConsts.GET_NICKNAME_FEE, MainHttpConsts.GET_NICKNAME_FEE, true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void setUserBlock(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post(MainHttpConsts.SET_USER_BLOCK, MainHttpConsts.SET_USER_BLOCK, true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void setStartNum(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post(MainHttpConsts.SET_START_NUM, MainHttpConsts.SET_START_NUM, true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void checkDunValidate(CaptchaBean captchaBean, HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("login.checkDunValidate", "setLoginInfo", true, httpCallback);
        if (post != null) {
            ((PostRequest) post.params("validate", captchaBean.validate, new boolean[0])).execute(httpCallback);
        }
    }

    public static void getPassCode(HttpCallback httpCallback) {
        PostRequest<JsonBean> post = HttpClient.getInstance().post("Login.getPassCode", MainHttpConsts.GET_PASS_CODE, true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }

    public static void refreshToken(HttpCallback httpCallback) {
        httpCallback.tag = "User.refreshToken";
        PostRequest<JsonBean> post = HttpClient.getInstance().post("User.refreshToken", "User.refreshToken", true, httpCallback);
        if (post != null) {
            ((PostRequest) ((PostRequest) post.params("uid", CommonAppConfig.getInstance().getUid(), new boolean[0])).params("token", CommonAppConfig.getInstance().getToken(), new boolean[0])).execute(httpCallback);
        }
    }
}
```

### sign

仔细观察其中的 `getRegisterCode()` 函数，其中包含了 `sign` 的生成方法：

```java
MD5Util.getMD5("mobile=" + str + HttpUtils.PARAMETERS_SEPARATOR + SALT);
// str=手机号不包含国际区号
// HttpUtils.PARAMETERS_SEPARATOR = "&"
// SALT = "<REDACTED_SALT>"
```

### auth_key

这个算法也很简单，从 `jadx-gui` 中搜索关键词 `?auth_key=` 一下就定位到了关键位置。

```java title="com.example.live.common.ApiConfig.java"
    public static String getSCDNAuthUrl(String str) {
        String str2 = HttpUtils.PATHS_SEPARATOR + PLATFORM + ".json";
        String substring = String.valueOf((System.currentTimeMillis() + 120000) - 1800000).substring(0, 10);  // 时间戳
        String deviceId = SystemUtil.getDeviceId();  // 自定义的一个计算设备ID的方式
        return String.format("%s%s?auth_key=%s-%s-%s-%s", str, str2, substring, deviceId, "0", MD5Util.getMD5(String.format("%s-%s-%s-%s-%s", str2, substring, deviceId, "0", SCDN_KEY)));  // 使用MD5验证
    }

    public static AuthBean getAuthBean(String str) {
        String substring = String.valueOf((System.currentTimeMillis() + 120000) - 1800000).substring(0, 10);
        String deviceId = SystemUtil.getDeviceId();
        String md5 = MD5Util.getMD5(String.format("%s-%s-%s-%s-%s", str, substring, deviceId, "0", SCDN_KEY));
        AuthBean authBean = new AuthBean();
        authBean.key = "auth_key";
        authBean.value = String.format("%s-%s-%s-%s", substring, deviceId, "0", md5);
        return authBean;
    }

```

```java title="SystemUtil.java"
public class SystemUtil {
    public static String getDeviceId() {
        return "35" + (Build.BOARD.length() % 10) + (Build.BRAND.length() % 10) + (Build.SUPPORTED_ABIS[0].length() % 10) + (Build.DEVICE.length() % 10) + (Build.DISPLAY.length() % 10) + (Build.HOST.length() % 10) + (Build.ID.length() % 10) + (Build.MANUFACTURER.length() % 10) + (Build.MODEL.length() % 10) + (Build.PRODUCT.length() % 10) + (Build.TAGS.length() % 10) + (Build.TYPE.length() % 10) + (Build.USER.length() % 10);
    }
}
```

在 `BuildConfig.java` 中有

```java
public static final String SCDN_KEY = "<REDACTED_SCDN_KEY>";
```

好了，这一下就非常明白了。

### login

```http
POST https://lv.example.com/api/public/?auth_key=<TIMESTAMP>-<DEVICE_ID>-0-<MD5_SIGN>&service=Login.userLogin HTTP/1.1
Accept-Language: zh-CN,zh;q=0.8
User-Agent: okhttp-okgo/jeasonlzy
Content-Type: application/x-www-form-urlencoded
Content-Length: 111
Host: lv.example.com
Connection: Keep-Alive
Accept-Encoding: gzip
Cookie: PHPSESSID=<REDACTED_SESSION_ID>

version=1.23.0&reg_code=&user_login=<REDACTED_PHONE>&user_pass=<REDACTED_CODE>&code=<REDACTED_CODE>&pushid=&type=mobile&source=android
```

其中的用户密码和 `code` 都是验证码。登录成功后返回一个包含账户与鉴权字段的 JSON：

```json
{
"ret": 200,
"data": {
"code": 0,
"msg": "",
"info": [
{
"realname": "",
"qq": "",
"wx": "",
"mobile": "<REDACTED_PHONE>",
"email": "",
"gamename": "live000000",
"id": "<REDACTED_UID>",
"user_nicename": "手机用户****",
"avatar": "https://oss.example.com/huantu/tx.png?8",
"avatar_thumb": "https://oss.example.com/huantu/tx.png?0",
"sex": "2",
"signature": "这家伙很懒，什么都没留下",
"coin": "0",
"consumption": "0.00",
"votestotal": "0.00",
"province": "",
"city": "好像在火星",
"birthday": "",
"login_type": "phone",
"last_login_time": "2021-07-01 19:48:51",
"location": "",
"illegal_cnt": "0",
"unblock_time": "0000-00-00 00:00:00",
"isreg": "0",
"isagent": "0",
"is_set_pwd": "0",
"level": "1",
"level_anchor": "1",
"token": "<REDACTED_TOKEN>",
"is_auth": 0,
"kefu": "https://service.example.com/service.html?cid=<REDACTED_CID>"
},
{
"userid": "<REDACTED_UID>",
"username": "live000000",
"issafe": "28",
"maxpoint": 85,
"usertype": "1",
"lockcard": "0",
"unmormal": "0",
"uploadlevel": "0",
"identity": "0",
"nickname": "live000000",
"language": "utf8_zhcn",
"loadmoney": "0.0000",
"loginmsg": "",
"parentid": "1928211",
"wrong_pswd_count": "0",
"email": "",
"securitypwd": false,
"istester": "0",
"lvtopid": "124",
"lvproxyid": "1928211",
"isallowcs": "1",
"channelid": "1",
"channel": "娱乐平台",
"ename": "xingyun",
"isfrozen": "0",
"frozentype": "0",
"isdeleted": "0",
"iscallback": "0",
"lastip": "x.x.x.x",
"lasttime": "2021-07-01 19:53:00",
"lastupsectime": "1970-01-01 00:00:00",
"layerid": "0",
"vip_level": "0",
"avatar": "https://cdn.example.com/images/avatar/sys_001.jpg",
"login_mode": "loginpwd",
"innertester": 1,
"money": "0.0000",
"ischatadmin": "0",
"level_name": "vip0",
"x-auth-token": "<REDACTED_TOKEN>"
}
],
"x-auth-token": "<REDACTED_TOKEN>",
"sign": "<REDACTED_SIGN>",
"expire": 1625226922
},
"msg": ""
}
```

其中比较重要的是 `x-auth-token` / `sign` / `expire` / `id`，后续请求都会用到。

## 获取播放地址

```http
POST https://lv.example.com/api/public/?auth_key=<TIMESTAMP>-<DEVICE_ID>-0-<MD5_SIGN>&service=Home.getHot HTTP/1.1
Accept-Language: zh-CN,zh;q=0.8
User-Agent: okhttp-okgo/jeasonlzy
Connection: keep-alive
referer: https://lv.example.com
Content-Type: application/x-www-form-urlencoded
Content-Length: 69
Host: lv.example.com
Accept-Encoding: gzip

version=1.23.0&uid=<REDACTED_UID>&token=<REDACTED_TOKEN>&p=2
```

返回的 JSON 载荷为明文，包含了完整的房间列表与拉流字段。
