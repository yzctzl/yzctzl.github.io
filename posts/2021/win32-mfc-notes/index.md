---
title: "Win32 API 与 MFC 核心机制学习笔记"
date: 2021-11-05
tags: ["Windows", "C++", "MFC"]
description: "Win32 API 窗口与消息机制，以及 MFC 程序启动、运行时类、消息映射与文档视图架构的源码注释笔记。"
---

整理自 Windows 桌面开发学习过程中的源码级注释笔记，涵盖 Win32 API 基础与 MFC 核心机制（程序启动、运行时类、动态创建、消息映射与文档视图架构）。

## 一、Win32 API 基础

```cpp title="win32.cpp"
// kernel32.dll / user32.dll / gdi32.dll
// windef.h      Windows数据类型
// winbase.h     kernel32 api
// wingdi.h      gdi32 api
// winuser.h     user32.api
// winnt.h       UNICODE support
// windows.h     所有WINDOWS头文件的集合

#include <windows.h>
int WinMain(HINSTANCE hIns, HINSTANCE hPreIns, LPSTR lpCmdLine, int nCmdShow){
// 阻塞函数，提示框消失阻塞返回
    MessageBox(NULL, "hello", "Information", MB_YESNOCANCEL|MB_ICONERROR);
}

// 创建窗口的过程
// 定义 WinMain 函数
// 定义窗口处理函数  - 自定义，处理消息
// 注册窗口类  - 向操作系统写入一些数据
// 创建窗口  - 内存中创建窗口
// 显示窗口  - 绘制窗口的图像
// 消息循环  - 获取、翻译、派发消息
// 消息处理

#include <windows.h>

//窗口处理函数
LRESULT CALLBACK WndProc(HWND hWnd, UINT msgID, WPARAM wParam, LPARAM lParam) {
    return DefWindowProc(hWnd, msgID, wParam, lParam);
}

// 入口函数
int CALLBACK wWinMain(HINSTANCE hIns, HINSTANCE hPreIns, LPSTR lpCmdLine, int nCmdShow) {
    // 注册窗口类
    WNDCLASS wc = { 0 };
    wc.cbClsExtra = 0;
    wc.cbWndExtra = 0;
    wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    wc.hCursor = NULL;
    wc.hIcon = NULL;
    wc.hInstance = hIns;
    wc.lpfnWndProc = WndProc;
    wc.lpszClassName = L"Main";
    wc.lpszMenuName = NULL;
    wc.style = CS_HREDRAW | CS_VREDRAW;
    // 将以上所有赋值全部写入操作系统
    RegisterClass(&wc);
    //在内存中创建窗口
    HWND hWnd = CreateWindow(L"Main", L"window", WS_OVERLAPPEDWINDOW, 100, 100, 500, 500, NULL, NULL, hIns, NULL);
    // 显示窗口
    ShowWindow(hWnd, SW_SHOW);
    UpdateWindow(hWnd);  //重绘 刷新
    // 消息循环
    MSG nMsg = { 0 };
    while (GetMessage(&nMsg, NULL, 0, 0)) {
        TranslateMessage(&nMsg);
        // 将消息交给窗口处理函数
        DispatchMessage(&nMsg);
    }

    return 0;
}

// 系统调用函数的参数
LPSTR == char*
LPCSTR == const char*
LPWSTR == wchar_t*
LPCWSTR == const wchar_t*
LPTSTR == TCHAR*
LPCTSTR == const TCHAR*

// 注册窗口类
// 窗口类是包含了窗口的各种参数信息的数据结构
// 每一个窗口都有窗口类，基于窗口类创建窗口
// 每个窗口类都有一个名称，使用前必须注册到操作系统

// 窗口类的分类
// 系统窗口类：由操作系统创建好的窗口类，应用直接使用，比如 BUTTON EDIT
// 应用程序全局和局部窗口类：用户自定义，全局的所有模块都可以使用，局部的本模块可使用

ATOM RegisterClass( CONST WNDCLASS *lpWndClass);  // 注册成功，返回一个数据标志
typedef struct tagWNDCLASSW {
    UINT        style;            // 窗口类风格
    WNDPROC     lpfnWndProc;      // 窗口处理函数
    int         cbClsExtra;       // 窗口类的附加数据buff大小
    int         cbWndExtra;       // 窗口的附加数据的buff
    HINSTANCE   hInstance;        // 当前模块的实例句柄
    HICON       hIcon;            // 窗口图标句柄
    HCURSOR     hCursor;          // 鼠标的句柄
    HBRUSH      hbrBackground;    // 窗口的背景色
    LPCWSTR     lpszMenuName;     // 窗口菜单资源的ID字符串
    LPCWSTR     lpszClassName;    // 窗口类的名称
} WNDCLASSW, *PWNDCLASSW, NEAR *NPWNDCLASSW, FAR *LPWNDCLASSW;

style : CS_GLOBALCLASS 全局窗口类
CS_HREDRAW 水平方向变化时重绘 
CS_VREDRAW 垂直方向变化时重绘 
CS_DBLCLKS 接受鼠标双击
CS_NOCLOSE 窗口没有关闭按钮

HWND CreateWindowEx(
    _In_ DWORD dwExStyle,            // 窗口的扩展风格
    _In_opt_ LPCWSTR lpClassName,    // 已经注册的窗口类名称
    _In_opt_ LPCWSTR lpWindowName,   // 窗口标题栏名字
    _In_ DWORD dwStyle,              // 窗口的基本风格
    _In_ int X,                      // 窗口大小位置
    _In_ int Y,
    _In_ int nWidth,
    _In_ int nHeight,
    _In_opt_ HWND hWndParent,         // 窗口的父窗口句柄
    _In_opt_ HMENU hMenu,             // 窗口菜单句柄
    _In_opt_ HINSTANCE hInstance,     // 应用程序实例句柄
    _In_opt_ LPVOID lpParam);         // 窗口创建时附加参数

// 窗口创建的过程
//1. 系统根据传入的窗口类名称，在应用程序的局部窗口类中去查找，，如果找到了执行2，没找到执行3
//2. 局部窗口类与创建窗口时传入的HINSTANCE变量，如果发现相等，创建和注册的窗口类在同一模块，创建窗口返回，如果不相等，继续执行3
//3. 在应用程序全局窗口类，如果找到执行4，如果找不到，执行5
//4. 使用找到的窗口类的信息，创建窗口返回
//5. 在系统窗口类中查找，如果找到创建窗口返回，否则创建窗口失败

匹配查找窗口类
if(找到窗口类){
    申请一大块内存，将窗口数据信息放入这块内存；
    返回这块内存的句柄
}else{
    没找到，返回空
}

//////////////////////////////////////////////////////////////////////////////////////////
#include <windows.h>

//窗口处理函数
LRESULT CALLBACK WndProc(HWND hWnd, UINT msgID, WPARAM wParam, LPARAM lParam) {
    switch (msgID) {
    case WM_DESTROY:
        PostQuitMessage(0);
        break;
    }
    return DefWindowProc(hWnd, msgID, wParam, lParam);
}

// 入口函数
int CALLBACK WinMain(HINSTANCE  _In_ hIns, HINSTANCE  _In_opt_ hPreIns, LPSTR  _In_ lpCmdLine, int  _In_ nCmdShow) {
    // 注册窗口类
    WNDCLASS wc = { 0 };
    wc.cbClsExtra = 0;
    wc.cbWndExtra = 0;
    wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    wc.hCursor = NULL;
    wc.hIcon = NULL;
    wc.hInstance = hIns;         //
    wc.lpfnWndProc = WndProc;
    wc.lpszClassName = L"Main";  //
    wc.lpszMenuName = NULL;
    wc.style = CS_HREDRAW | CS_VREDRAW;
    // 将以上所有赋值全部写入操作系统
    RegisterClass(&wc);
    //在内存中创建窗口
    HWND hWnd = CreateWindowEx(WS_EX_TOPMOST, L"Main", L"window", WS_OVERLAPPEDWINDOW,
                               100, 100, 500, 500, NULL, NULL, hIns, NULL);
    // 显示窗口
    ShowWindow(hWnd, SW_SHOW);
    UpdateWindow(hWnd);  //重绘 刷新
    // 消息循环
    MSG nMsg = { 0 };
    while (GetMessage(&nMsg, NULL, 0, 0)) {
        TranslateMessage(&nMsg);
        // 将消息交给窗口处理函数
        DispatchMessage(&nMsg);
    }

    return 0;
}
/////////////////////////////////////////////////////////////////////////////////////////

// 创建子窗口：设置父窗口句柄 WS_CHILD|WS_VISIBLE

// 消息的概念和作用
//   窗口句柄
//   消息ID
//   消息的两个参数 两个附带信息
//   消息产生的时间
//   消息产生时鼠标的位置
typedef struct tagMSG {
    HWND        hwnd;
    UINT        message;
    WPARAM      wParam;
    LPARAM      lParam;
    DWORD       time;
    POINT       pt;
#ifdef _MAC
    DWORD       lPrivate;
#endif
} MSG, *PMSG, NEAR *NPMSG, FAR *LPMSG;

// 消息的作用
//   当系统通知窗口工作时，就采用消息的方式派发给窗口的窗口处理函数

DispatchMessage(&nMsg){
    nMsg.hWnd --> 保存窗口数据的内存 --> WndProc(HWND hWnd, UINT msgID, ...){
        //回到自己的代码
    }
}

// 窗口处理函数
LRESULT CALLBACK    WndProc(HWND, UINT, WPARAM, LPARAM);
// 当系统通知窗口时，会调用窗口处理函数，同时将消息ID和消息参数传递给窗口
// 在窗口处理函数中，不处理消息就使用默认：DefWindowProc

// GetMessage  抓取本进程的消息
BOOL GetMessage(
    _Out_ LPMSG lpMsg,        // 存放获取到的消息
    _In_opt_ HWND hWnd,       // 窗口句柄
    _In_ UINT wMsgFilterMin,   // 获取消息的最小ID
    _In_ UINT wMsgFilterMax);  // 获取消息的最大ID    限定ID范围
// 最后两个参数 0 0 表示本进程所有消息都抓
// 返回值能直接影响程序是否可以退出 
// If the function retrieves a message other than WM_QUIT, the return value is nonzero.
// If the function retrieves the WM_QUIT message, the return value is zero.
PostQuitMessage(WM_QUIT);
// The PostQuitMessage function posts a WM_QUIT message to the thread's message queue and returns immediately;
TranslateMessage(&nMsg) // 翻译消息，将按键消息 翻译成字符消息
// 检查消息是否为按键消息，如果不是按键消息，不做任何处理

// 下面开始介绍一些消息
// WM_DESTORY 产生于窗口被销毁时； wParam lParam == 0；产用于做善后处理

// WM_SYSCOMMAND 点击三个按钮最大小关闭以及标题栏的各种选项 
// wParam 具体点记得位置 SC_CLOSE
// lParam 鼠标光标的位置 LOWORD(lParam) 水平位置 HIWORD(lParam) 垂直位置
// 常用在窗口关闭时，提示用户处理

// WM_CREATE 窗口创建成功，但还没有显示
// wParam  = 0；lParam CREATESTRUCT类型的指针，获取的是 CreateWindowsEx 的全部12个参数
// 常用语初始化窗口参数、资源等等包括创建子窗口

// WM_SIZE 在窗口的大小发生变化之后，创建窗口也会产生
// wParam 窗口大小变化的原因
// lParam 窗口变化后的大小 LOWORD(lParam) 变化后的宽度 HIWORD(lParam) 高度
// 长于后窗口大小变化之后调整内各个部分布局

// WM_QUIT 程序员发出 PostQuitMessage()
// wParam PostQuiteMessage 函数传递的参数
// 用于结束消息循环，当GetMessage收到这个消息之后，会返回FALSE结束while，退出消息循环

// 消息循环的阻塞
// GetMessage 获取消息 将消息从系统中移除 阻塞函数 当无消息时，等候下一条消息
// PeekMessage 侦察兵 只负责侦查不负责处理 以查看方式从系统获取消息，可以不处理，非阻塞
// 如果侦察兵侦察到有消息，派出 GetMessage 
PeekMessage(
    _Out_ LPMSG lpMsg,
    _In_opt_ HWND hWnd,
    _In_ UINT wMsgFilterMin,
    _In_ UINT wMsgFilterMax,
    _In_ UINT wRemoveMsg);  // 移除标识 PM_REMOVE / PM_NOREMOVE 是否把消息从系统中移除

// 发送消息
// SendMessage 发送消息 会等待消息处理结果，没有放到系统中
// PostMessage 投递消息，发出后立即返回，投递到系统中
BOOL SendMessage / PostMessage(
    _In_opt_ HWND hWnd,  // 消息发送的目标窗口
    _In_ UINT Msg,       // 消息ID
    _In_ WPARAM wParam,  // 消息参数
    _In_ LPARAM lParam); // 消息参数

// 消息分类
// 0 - 0x03FF  系统消息，可以在程序中直接使用，一般：要么负责处理要么负责发送
// 0x0400 - 0x7FFF 用户自定义的消息，有用户自己发出自己处理
// 自定义消息宏：WM_USER

// 消息队列
// 用于存放消息的队列、在队列中先进先出、所有窗口程序都具有消息队列、可从队列中抓取消息
// 系统消息队列：操作系统维护的消息队列，存放系统产生的所有消息
// 程序消息队列：属于每一个应用程序（线程？进程）的，由应用程序自己维护

// 消息的按照处理过程分类：队列消息和非队列消息
// 队列消息：消息的放松和获取都是通过消息队列完成的
// 非队列消息：消息的发送和获取都是通过直接调用消息的窗口处理完成的

// 队列消息：产生后先存放到系统消息队列，然后每隔一段时间转发到程序消息队列
// 必须进队列的消息：WM_QUIT
   nMsg->hWnd->hInstance  // 系统转发消息的一句
-----------------|
|  系统消息       |   ---->  ---------    -----> GetMessage / PeekMessage
|                |          |进程消息|				|
|                |          |       |			TranslateMessage
|                |          ---------				|
|                |	<-- PostMessage 		DispatchMessage
|                |						|
|                |					WndProc
-----------------

// 非队列消息：SendMessage  直接发送给窗口处理函数等候处理
// 常见的比如：WM_CREATE--必须不能进队列；WM_SIZE

// GetMessage()  // 从本进程抓取消息
//在本程序的消息队列中找消息，如果有，检查是否满足条件，满足抓出，否则不管
//如果没有消息，询问系统消息队列获取属于本程序的消息，如果系统队列里有，则系统转发
//如果系统队列里也没有消息，检查所有窗口的重绘需求，有的话产生 WM_PAINT，取消息再返回处理
//如果没有重绘区域，检查定时器，如果有到时的产生 WM_TIMER 返回处理执行
//如果没有定时器到时，整理程序资源和内存
//GetMessage() 会继续等待下一条消息，进入阻塞，PeekMessage() 则会返回 FLASE
//GetMessage 抓到 WM_QUIT 就返回 FALSE

// WM_PAINT 窗口需要绘制的时候，GetMessage() 没抓到消息
// wParam lParam == 0  专用于画图
//1. 开始绘图
HDC BeginPaint(HWND, LPPAINTSTRUCT) //返回绘图设备句柄
//2. 正是绘图
//3. 结束绘图
BOOL EndPaint(HWND, CONST PAINTSTRUCT)

// 声明窗口无效区域：InvalidateRect(HWND, CONST RECT*, BOOL)

// 键盘消息
WM_KEYDOWN  WM_KEYUP  
WM_SYSKEYDOWN alt f10 WM_SYSKEUUP

WM_CHAR
TranslateMessage 在转换 WM_KEYDOWN 的时候，对于可见字符可以产生 WM_CHAR 不可见字符无此消息

TranslateMessage(&nMsg){
    if(nMsg.message != WM_KEYDOWN)
        return ;
    根据 nMsg.wParam 获知哪个按键被按下
    if(按下了不可见字符)
        return ;
    查看 CapsLock 是否打开
    if(打开)
        PostMessage(nMsg.hWnd, WM_CHAR, 65, ...)  //A
    else(关闭)
        PostMessage(nMsg.hWnd, WM_CHAR, 97, ...)  //a
}

 // 鼠标消息
//鼠标的基本消息  
// wParam 其他按键状态 Ctrl/Shift
// lParam 客户区坐标下鼠标的位置 LOWORD X坐标 HIWORD Y坐标
// 一般情况下按下和抬起是成对出现的
WM_LBUTTONDOWN
WM_LBUTTONUP
WM_RBUTTONDOWN
WM_RBUTTONUP
WM_MOUSEMOVE
//鼠标双击消息
// wParam 其他按键状态 Ctrl/Shift
// lParam 客户区坐标下鼠标的位置 LOWORD X坐标 HIWORD Y坐标
// 消息产生的顺序：WM_LBUTTONDOWN WM_LBUTTONUP WM_LBUTTONDBCLK WM_LBUTTONUP
// 使用时需要在注册窗口的风格中添加 CS_DBLCLKS
WM_LBUTTONBLCLK
WM_RBUTTONBLCLK
//滚轮消息
// wParam LOWORD 其他按键的状态   HIWORD 滚轮的偏移量，通过正负值表示滚动方向
// lParam 屏幕坐标系下鼠标的位置 LOWORD X坐标 HIWORD Y坐标
WM_MOUSEWHEEL

//定时器消息
// 现在程序中埋下定时器，当达到时间间隔时，GetMessage发送WM_TIMER消息，毫秒级但准确地低
WPARAM //定时器的ID
LPARAM //定时器处理函数的指针 
// 创建定时器
UINT_PTR SetTimer(
    _In_opt_ HWND hWnd,  // 定时器窗口句柄
    _In_ UINT_PTR nIDEvent,  // 定时器ID
    _In_ UINT uElapse,   // 时间间隔
    _In_opt_ TIMERPROC lpTimerFunc);  // 定时器处理函数指针，一般不用

BOOL KillTimer(
    HEND hWnd,
    UINT_PTR uIDEvent);   //定时器ID

// 菜单分类
// 窗口的顶层菜单、弹出式菜单、弹出式菜单
// HMENU 菜单句柄，表示菜单，ID表示菜单项

1. 添加菜单资源
2. 加载菜单资源
    1. 注册窗口类时设置菜单  lpszMenuName = (TCHAR*)(IDR_MENU1)
    2. 创建窗口传参设置菜单  CreateWindowEx 倒数第三个参数
    3. 在主窗口 WM_CREATE 消息中加入 SetMenu 函数

HMENU LoadMenu(
    HINSTANCE hInstance, //handle to module,在全局变量中保存
    LPCTSTR lpMenuName); //menu name or resource identifier，强转
    
    
    
// 命令消息的处理
// WM_COMMAND 所有菜单项发出的消息都是这个
// WPAPRAM LOWORD菜单项的ID
// 

// 图表资源 ico 后缀的图片
// 加载图标
HICON LoadIcon(
    HINSTANCE hInstance,
    LPCTSTR lpIconName);  // 和上面加载menu几乎一致
    

// 光标资源
// 添加光标资源 贯标默认大小32x32 每个光标只有一个 HotSpot，是当前鼠标的热点
HCURSOR LoadCursor(
    HINSTANCE hInstance,
    LPCTSTR lpCursorName);
添加资源，各种LOAD
// 设置资源
// 在注册窗口时设置光标；使用 SetCursor 设置光标

//HCURSOR SetCursor (HCURSOR hCursor); //handle to cursor
//必须放在 WM_SETCURSOR 消息处理中调用
//WM_SETCURSOR 消息参数
// Sent to a window if the mouse causes the cursor to move within a window and mouse input is not captured.
//WPARAM 当前使用的光标句柄
//LPARAM LOWOARD 当前区域的代码  HTCLIENT、HTCAPTION 在那个区域活动
//HIWORD 当前鼠标消息ID

DefWindowProc()  会自动改成 WNDCLASS hCursor
所以无法察觉

添加字符串资源，添加一个字符串表
int LoadString(
    HINSTANCE hInstance,  // 在本进程的内存中
    UINT uID,             // 字符串ID
    LPTSTR lpBuffer,      // 存放字符串的 BUFF
    int nBufferMax)       // 字符串 BUFF 的长度

加速键、快捷键
添加：添加加速键资源，增加命令ID对应的加速键

HACCEL LoadAccelerators(  //加载 加速键表
    HINSTANCE hInstance,
    LPCTSTR lpTableName);  //返回的是 加速键表

int TranslateAccelerator(  //翻译加速键，是加速键返回非零，不是的话返回0
    HWND hWnd,              // 处理消息的窗口句柄
    HACCEL hAccTable,         // 加速键表句柄
    LPMSG lpMsg);            // 消息

菜单项的 ID 和加速键的 ID 相同就可以绑定

TranslateAccelerator(hWnd, hAccTable, lpMag){
    if(nMsg.message != WM_KEYDOWN)
        return 0
    根据 nMsg.wParam 键码值获知哪些按键被按下,如 Ctrl+M
    根据 Ctrl+M 到 AccTable 匹配
    if(没找到)
        return 0;
    else {
        SendMessage(hWnd, WM_COMMAND, ID_FILE_NEW|||1, ...)
        return 1;
    }
}

加速键发的消息：WPARAM： HIWORD 为1表示加速键，为0表示菜单 ；  LOWORD表示命令ID

绘图设备  DC(Device COntext) 绘图上下文，绘图描述表

HDC 绘图设备句柄
GDI Windows graphics device interface
RGB = 24b
RGBA = 4 x 8b = 32b
COLORREF  实际上是 DWORD
使用 RGB 宏 确定一个颜色，返回一个 COLORREF
GetRValue / GetGValue / GetBValue  返回三个基本色

COLORREF SetPixel(  // 返回原色
    HDC hdc,
    int X, Y,
    COLORREF crColor);

MoveToEx //指明窗口的当前点，修改窗口的当前点
LineTo //从窗口的当前点，到LineTo指定的点划线，还会把当前点移动到指定点
LineTo 调用了 MoveToEx

封闭图形：能用画刷填充的封闭图形叫做「封闭图形」
Rectangle  Ellipse

GDI 绘图对象
画笔：HPEN 画笔句柄
画笔的作用：线的颜色、线型、线粗
1. 创建画笔：
HPEN CreatePen(
    int fnPenStyle;  //PS_SOILD - 实心线，可以支持多个像素宽其他线型只有一个像素宽
    int nWidth,  //其他，只有一个像素宽
    COLORREF crColor);
2. 将画笔应用到 DC
HGDIOGJ SelectObject(  // 返回原来的GDI绘图设备句柄
    HDC hdc,    //绘图设备句柄
    HGDIOBJ hgdiobj);  //GDI绘图对象句柄，画笔句柄
3. 绘图
4. 取出DC中的画笔
将原来的画笔使用SelelctObject函数放入DC设备中，返回的就是
5. 释放画笔
BOOL DeleteObject(HGDIOBJ hObject);
只能删除不被DC使用的画笔，释放前必须取出

画刷 给封闭图形填充颜色或者图案,多条直线围起来不是封闭图形
HBRUSH 画刷句柄
1. CreateSolidBrush  创建实心画刷
CreateHatchBrush     创建纹理画刷
2. 将画刷应用到DC  SelectObject
3. 绘图
4. 从DC中取出
5. 删除画刷     DeleteObject
6. 使用 GetStockObject 获取系统维护的画刷、画笔，如果不使用画刷填充，使用 NULL_BRUSH
GetStockObject 无需 DeleteObject

位图相关：光栅图形，矢量图形
位图的使用
1. 在资源中添加为土资源
2. 在资源中加载位图 LoadBitmap
3. 创建一个与当前DC匹配的 内存DC
HDC CreateCompatibleDC(HDC hdc); 返回创建好的句柄
4. 将位图放入匹配的 DC 中，SelectObject
5. 成像
BOOL  WINAPI BitBlt( 
    _In_ HDC hdc,   //目标 DC
    _In_ int x,     // 目标左上X坐标
    _In_ int y,     //目标左上Y坐标
    _In_ int cx,    //目的宽度
    _In_ int cy,      // 目的高度
    _In_opt_ HDC hdcSrc,    // 源DC
    _In_ int x1,        //源左上X坐标
    _In_ int y1,        //源左上Y坐标
    _In_ DWORD rop);        //成像方法
缩放成像
BOOL  WINAPI StretchBlt(
    _In_ HDC hdcDest, 
    _In_ int xDest, 
    _In_ int yDest, 
    _In_ int wDest, 
    _In_ int hDest, 
    _In_opt_ HDC hdcSrc, 
    _In_ int xSrc, 
    _In_ int ySrc, 
    _In_ int wSrc,   // 源 DC 宽
    _In_ int hSrc, 
    _In_ DWORD rop);
6. 取出位图 SelectObject
7. 释放位图 DelectObject
8. 释放匹配DC  DelectDC

字符的绘制
TextOut 在制定位置绘制字符串
int DrawText(
    HDC hDC,
    LPCTSTR lpString,
    int nCount,
    LPRECT lpRect,  //上下左右
    UINT uFormat);  //

更该字符串颜色 
SetTextColor 
SetBkColor
SetBkMode OPAQUE / TRANSPARENT  不透明 和 透明

Windows 中常用 TrueType 格式的文件
字体名 
HFONT  自体句柄

1. 创建字体
HFONT   WINAPI CreateFontW( 
    _In_ int cHeight,   宽度
    _In_ int cWidth,    高度，0 自匹配
    _In_ int cEscapement,   倾斜角度
    _In_ int cOrientation,  旋转角度
    _In_ int cWeight,       字重
    _In_ DWORD bItalic,     斜体
    _In_ DWORD bUnderline,      下划线
    _In_ DWORD bStrikeOut,      删除线
    _In_ DWORD iCharSet,         字符集
    _In_ DWORD iOutPrecision,    输出精度
    _In_ DWORD iClipPrecision,    剪切精度
    _In_ DWORD iQuality,           输出质量
    _In_ DWORD iPitchAndFamily,       匹配字体
    _In_opt_ LPCWSTR pszFaceName);      字体名称
2. 应用字体到 DC
SelectObject
3. 绘制文字
DrawText
4. SelectObject
5. DeleteObject

普通窗口：自定义的函数调用缺省值 DefWindowProc

对话框窗口：缺省的函数调用自定义函数
缺省函数(){
    调用自定义函数()
    自定义函数返回了 FALSE 执行后续代码，返回 TRUE 缺省函数直接返回
}

对话框分类：模式对话框和无模式对话框
模式对话框：本进程其他窗口不能使用

1. 对话框需要窗口处理函数
2. 需要注册窗口类
3. 创建对话框
4. 对话框的关闭

对话框窗口 回调 函数
INT　CALLBACK DialogProc(
    HWND hWndDlg,
    UINT uMsg,
    WPARAM wParam,
    LPARAM lParam);

return FALSE 接下来交给缺省函数
return TRUE  接下来无需缺省函数

// 模式对话框
INT DialogBox (
    HINSTANCE hInstance,
    LPCTSTR lpTemplate,
    HWND hWndParent,
    DLGPROC lpDialogFunc);
这是个阻塞函数，只有当对话框关闭后才返回
返回值通过 EndDialog 设置可以返回
销毁模式对话框不能用 DestroyWindow，只能销毁对话框，不能解除阻塞
WM_INITDIALOG 对话框显示之前创建成功之后，出现这个消息，其他消息和普通窗口相同

无模式对话框  HWND CreateDialog(...)
非阻塞函数，返回窗口句柄，只能在内存中创建，要显示需要 ShowWindow()
销毁无模式 DestroyWindow

静态库：运行不存在，静态库会被连接到调用程序中，属于程序的归档
使用 C 语言创建静态库
1. 创建一个静态库项目
2. 添加库程序，源文件使用C文件
C 静态库的使用，无需声明
库路径设置：可以使用 pragma 关键词设置
#pragma comment(lib, "../lib/clib")

C++ 必须要声明，使用C静态库，添加 extern "C" 不换名

// 动态库
1. 运行时独立存在
2. 源码不会链接到执行程序
3. 使用时加载，使用动态库必须使动态库执行
// 与静态库的差别
1. 静态库是将代码嵌入程序，多次使用就有多份代码
动态库代码只有一份，其他函数通过函数地址使用，所以体积小
2. 静态库发生变化，信贷吗就需要重新链接嵌入到执行程序
动态库发生变化后，如果库中函数的定义未变化，其他使用DLL的程序不需要重新链接

动态库的创建
1. 创建一个动态库的项目
2. 添加库程序
3. 库程序要导出！！！提供给使用者库中的函数信息，放置在 DLL 的文件头中
    1. 声明导出  使用 _declspec(dllexport) 导出函数地址，用于给其他函数调用
        导出的都是换名之后的函数名，使用下面的方法导出的是不换名的函数名
    2. 模块定义文件  .def
        LIBRARY DLLFunc  // 库
         EXPORTS          // 库函数表
        DLL_MUL          // 导出的函数
动态库编译链接后会产生LIB文件，是用作动态库函数映射，相对地址，不同于静态库

动态库调用
隐式链接：操作系统负责使动态库执行
1. 头文件和函数原型：可以在函数原型的声明前增加 _declspec(dllimport)
2. 导入动态库的 LIB
3. 在程序中使用函数
4. 隐式链接的情况下，dll文件可以存放的路径
    1. 与执行文件同一目录
    2. 当前工作目录
    3. Windows目录、System32目录、System目录、PATH
显式链接：手动使动态库执行
1. 定义函数指针类型 typedef
2. 加载动态库 HMODULE LoadLibrary(LPCTSTR lpFileName); //动态库文件名或路径
HMODULE 也是 HINSTANCE，DLL实例句柄，找到了动态库所占内存
3. 获取函数真实地址，因为这时动态库已经加载了，可以获取内存中的真实地址，不是偏移了
FARPROC GetProcAddress(HMODULE hModule, LPCSTR lpProcName); 
4. 使用函数
5. 卸载动态库 BOOL FreeLibrary (HMODULE hModule);  //DLL实例句柄

动态库封装类 
在类名称之前增加 _declspec(dllexport)
写一个头文件给DLL和用户使用，用宏来区分
#ifdef DLLCLASS_EXPORTS
#define EXT_CLASS _declspec(dllexport)
#else
#define EXT_CLASS _declspec(dllimport)
#endif
class EXT_CLASS CMath {};

Windows的线程是可以执行代码的实例，系统是以线程为单位调度程序的。
一个程序当中可以有多个线程，实现多任务处理
Windows线程的特点
    1. 线程具有一个ID
    2. 每个线程都具有自己的内存栈
    3. 同一个进程中的线程使用同一个地址空间。除栈空间
线程的调度
    OS将CPU的执行时间划分成时间片，一次根据时间片执行不同的线程
    线程轮询：

创建线程
HANDLE CreateThread(
  LPSECURITY_ATTRIBUTES   lpThreadAttributes,  //安全的所有参数都已废弃
  SIZE_T                  dwStackSize,         // 线程栈的大小 1M对齐
  LPTHREAD_START_ROUTINE  lpStartAddress,      // 线程处理函数的函数地址，自己定义，系统调用
  __drv_aliasesMem LPVOID lpParameter,         // 传递给线程处理函数的参数，自定义
  DWORD                   dwCreationFlags,     // 线程创建方式
  LPDWORD                 lpThreadId           // 返回了线程 ID，这是个返回值
);
// 定义线程处理函数
DWORD WINAPI ThreadProc(
  _In_ LPVOID lpParameter  // 创建线程时，传递给线程参数，也就是上面的 lpParameter
);
//挂起与唤醒线程
DWORD SuspendThread(
    HANDLE hThread);
DWORD ResumeThread(
    HANDLE hThread);
// 结束制定线程，结束函数所在线程
BOOL TerminateThread(
    HANDLE hThread,
    DWORD dwExitCode);  // 退出码
VOID ExitThread(DWORD dwExitCode); // 只能自杀

GetCurrentThreadId()  // 获取当前线程ID
GetCurrentThread()    // 获取当前线程句柄

// 线程执行时无信号，当线程执行结束的时候才有信号，无信号->阻塞
// 等待单个句柄有信号，需要一个可等候的句柄，要有有无信号两种状态比如线程句柄
VOID WaitForSingleObject(
    HANDLE handle,      // 句柄 BUFF 的地址
    DOWRD dwMilliseconds);   // 等候时间，最大时间 INFINITE

DWORD WaitForMultipleObjects(
    _In_ DWORD nCount,  // 句柄数量
    _In_reads_(nCount) CONST HANDLE* lpHandles,  // 句柄BUFF地址
    _In_ BOOL bWaitAll,   //等候方式：TRUE 等待所有都有信号；FALSE 仅需一个
    _In_ DWORD dwMilliseconds   // 等待时间 INFINITE
    );

原子锁
相关问题：
    多个线程对同一个数据进行原子操作，会产生结果丢失；比如执行++
错误代码分析：
    当线程A执行g_value++时，如果线程切换时间正好是在线程A将值保存到g_value之前
    线程B继续执行g_value++，那么当线程A再次被切换回来之后，会将原来线程A保存的值
    覆盖保存到g_value之上，这样线程B的++操作就被覆盖了
使用原子锁函数：
    直接对数据所在的内存操作，并限制在一个瞬间只有一个线程访问
缺点：
    需要记忆大量函数，几乎每一个操作符都有个原子锁操作；只能对运算符加锁
优点：
    效率相对高

互斥：
相关问题：
    多个线程下代码和资源的共享使用
互斥的使用：
    1. HANDLE CreateMutexW( 
    _In_opt_ LPSECURITY_ATTRIBUTES lpMutexAttributes,
    _In_ BOOL bInitialOwner,  // 互斥的拥有者，TRUE谁创建属于谁，FLASE创建也不属于
    _In_opt_ LPCWSTR lpName  // 命名
    );  // 创建成功返回互斥句柄
            1.互斥在同一时刻仅有唯一线程拥有
            2.当互斥没有拥有者则有信号，有拥有者则无信号
        2. 等候互斥： WaitFor...    
            3.互斥的等候遵循谁先等候谁先获取
        3. 释放互斥
            BOOL ReleaseMutex(  HANDLE hMutex );
        4. 关闭互斥句柄：CloseHandle()
优点：
    应用范围比原子锁广

事件：
相关问题：
    线程之间的通知问题
使用：
    1. HANDLE CreateEventW(  // 可等候句柄
                    LPSECURITY_ATTRIBUTES lpEventAttributes,
                    // 复位（有信号变为无信号）方式，触发（无信号变为有信号）
                    BOOL                  bManualReset,   //TRUE手动，FALSE自动
                    BOOL                  bInitialState,  //事件初始状态，TRUE有信号
                    LPCWSTR               lpName          //事件名字
         );
    2. WaitFor...
    3. BOOL SetEvent(HANDEL hEvent);   // 触发事件
    4. BOOL ResetEvent(HANDEL hEvent);   // 复位事件
    5. 关闭事件  CloseHandle()
注意：
    事件的死锁
        1. WaitForSingleObject(hevent1,...)  ...  SetEvent(hevent2)
        2. WaitForSingleObject(hevent2,...)  ...  SetEvent(hevent1)
        如果 事件1 最开始没信号，就死锁了
        
        
        
        
        
        
        
信号量：
相关问题：
    类似于事件，解决多个线程通知问题，提供一个计数器
使用：
    1. HANDLE CreateSemaphoreW(
            _In_opt_ LPSECURITY_ATTRIBUTES lpSemaphoreAttributes,
            _In_ LONG lInitialCount,  //信号量的初始计数值
            _In_ LONG lMaximumCount,  //信号量的最大值
            _In_opt_ LPCWSTR lpName   //命名
            ); //返回创建成功返回的信号量句柄
    //信号量的计时器为0的时候，信号量句柄无信号，计数值 >0，有信号
    2. WaitFor...  // 每等候通过一次，信号量信号-1，直到为0阻塞
    3. BOOL ReleaseSemaphore(
            _In_ HANDLE hSemaphore,            //信号量句柄
            _In_ LONG lReleaseCount,          // 释放数量
            _Out_opt_ LPLONG lpPreviousCount  // 返回释放前的计数值
            );   //返回信号量句柄

```

## 二、MFC 核心机制

```c title="virtual.c"
//程序启动机制
AFX_MODULE_STATE   // 当前程序模块状态信息
AFX_MODULE_THREAD_STATE   // 当前程序线程状态信息
_AFX_THREAD_STATE     // 当前程序线程信息

CWinApp::CWinApp() { // 构造全局对象 theApp
    // 获取全局变量地址：当前程序模块状态信息
    AFX_MODULE_STATE* pModuleState = AfxGetModuleState();
    // 获取全局变量地址：当前程序线程状态信息
    AFX_MODULE_THREAD_STATE* pThreadState = pModuleState->m_thread;
    // 将 &theApp 放入 当前程序线程状态信息
    pThreadState->m_pCurrentWinThread = this; // this == theApp
    ASSERT(AfxGetThread(){
        AFX_MODULE_THREAD_STATE* pState = AfxGetModuleThreadState(){
            AFX_MODULE_THREAD_STATE* pResult=AfxGetModuleState()->m_thread.GetData();
            return pResult;
        }
        CWinThread* pThread = pState->m_pCurrentWinThread;
        return pThread;  // 返回的是 &theApp
    } == this);  // 断言
    // 将 &theApp 放入 当前程序模块状态信息
    pModuleState->m_pCurrentWinApp = this;
    ASSERT(AfxGetApp() == afxCurrentWinApp(){
        return AfxGetModuleState()->m_pCurrentWinApp;  // 返回的是 &theApp
    } == this);
}

WinMain(...){
    return AfxWinMain(hInstance, hPrevInstance, lpCmdLine, nCmdShow){
        // 都拿到了 &theApp 地址
        CWinThread* pThread = AfxGetThread();
        CWinApp* pApp = AfxGetApp();
        // 调用了 CWinApp 的一个虚函数
        pApp->InitApplication()
        pThread->InitInstance(){ /* 回到自己的代码 */     }
        // 消息循环
        nReturnCode = pThread->Run(){
            return CWinThread::Run(){
                for (;;){
                    while (!::PeekMessage(...)){  // 没有消息的时候
                        OnIdle()  // 空闲处理
                    }
                    do{
                    if(!AfxInternalPumpMessage(){
                    // 抓 WM_QUIT 消息，抓到返回 FLASE
                        ::GetMessage()
                        ::TranslateMessage();
                        ::DispatchMessage();
                    }){
                        return ExitInstance();  // 程序结束前调用应用程序类虚函数，善后处理
                    }
                    while(::PeekMessage());  // 有消息的时候，循环处理次消息
                }
            }
        }
    }
}

//窗口创建机制
// 创建钩子
HHOOK SetWindowsHookEx(
    int idHOOK,   // 钩子码
    HOOKPROC lpfn,  // 钩子处理函数
    HINSTANCE hMod,  // 应用程序实例句柄
    HWORD dwThreadId   // 线程ID
);
// 钩子处理函数
LRESULT CALLBACK CBTProc(
    int nCode,   // 钩子码
    WPARAM wParam, // 刚刚创建成功的窗口句柄
    LPARAM lParam
);
// 更改窗口处理函数
LOG_PTR SetWIndowLogPtr(
    HWND hWnd,
    int nIndex,
    LONG_PTR dwNewLog
);

// 创建窗口
CMyFrameWnd* pFrame = new CMyFrameWnd;
pFrame->Create(NULL, "MFCBase"){  // 函数内部的 this == pFrame
    // 加载菜单
    // CreateEx
    CreateEx(dwExStyle, NULL == lpszClassName, ...){
        CREATESTRUCT cs;
        cs.lpszClass = lpszClassName;    // == NULL
        // 获取 WinMain 第一个参数
        cs.hInstance = AfxgetInstancehandle();
        ...
        PreCreateWindow(cs){
            AfxDeferRegisterClass(AFX_WNDFRAMEORVIEW_REG){
            // 设计窗口类
                WNDCLASS wndcls; 
                wndcls.lpfnWndProc = DefWindowProc;  // 这样赋值没法处理消息
                ...
                _AfxRegisterWithIcon(pWndCls == &wndcls, _afxWndFrameOrView, AFX_IDI_STD_FRAME){
                    pWndCls->lpszClassName = lpszClassName;
                    return AfxRegisterClass(pWndCls){
                    // 注册窗口类
                        RegisterClass(lpWndClass)
                        ...
                    }
                }
            }
            // 下面保存窗口名称，就是上面代码中创建的窗口类
            cs.lpszClass = _afxWndFrameOrView; // 数组名，char类型的数组
        }
        AfxHookWindowCreate(this){  // this == pFrame
        // 获取当前程序线程信息
            _AFX_THREAD_STATE* pThreadState = _afxThreadState.GetData();
            // 埋钩子,WH_CBT 仅对 WM_CREATE 起作用
            pThreadState->m_hHookOldCbtFilter = ::SetWindowsHookEx(WH_CBT, _AfxCbtFilterHook, ...);
            // 讲自己 new 的 pFrame 保存到 当前程序线程信息
            pThreadState->m_pWndInit = pWnd;
        }
        // 此函数执行成功创建窗口，产生 WM_CREATE 消息，将被钩子处理函数勾走
        CreateWindowEx(...);
        // WPARAM == 刚才创建成功的窗口句柄
        _AfxCbtFilterHook(int code, WPARAM wParam, LPARAM lParam){
            // 获取 当前程序线程信息
            _AFX_THREAD_STATE* pThreadState = _afxThreadState.GetData();
            // 拿到 pFrame
            CWnd* pWndInit = pThreadState->m_pWndInit;  // pWndInit == pFrame
            // 拿到刚才创建成功的窗口句柄
            HWND hWnd = (HWND)wParam;
            // 窗口和框架绑定
            pWndInit->Attach(hWnd){
                CHandleMap* pMap = afxMapHWND(TRUE){
                // 拿到全局变量 当前程序线程状态信息
                    AFX_MODULE_THREAD_STATE* pState = AfxGetModuleThreadState();
                    // new 一个映射类对象，并将对象地址保存到 全局变量
                    pState->m_pmapHWND = new CHandleMap(...);
                    return pState->m_pmapHWND;
                }
                pMap->SetPermanent(m_hWnd = hWndNew, pFrame){//函数内部的 this 是 pMap
                    m_permanentMap[hWnd] = pFrame;
                    // AFX_MODULE_THREAD_STATE->m_pmapHWND[hWnd] == pFrame
                    // pFrame->m_hWnd == hWnd
                }
            }
            // 修改了窗口处理函数
            (WNDPROC)SetWindowLongPtr(hWnd, GWLP_WNDPROC,    AfxWndProc);
        }
    }
}

//消息映射机制：不重写 WindowProc
AfxWndProc(...){
    CWnd* pWnd = CWnd::FromHandlePermanent(hWnd);//窗口句柄找pFrame
    AfxCallWndProc(pWnd, hWnd, nMsg, wParam, lParam){//pWnd==pFrame
        // 以前重写这个虚函数，直接调用自己的代码
        lResult = pWnd->WindowProc(nMsg, wParam, lParam){
            //按照消息类型分道扬镳
            OnWndMsg(message, wParam, lParam, &lResult){
                //获取自定义的列表头，该列表包含了框架（也可是视图、文档等）及其祖先
                const AFX_MSGMAP* pMessageMap = GetMessageMap();
                const AFX_MSGMAP_ENTRY* lpEntry;
                // 遍历各个祖先类的 pMessageMap
                for (; pMessageMap->pfnGetBaseMap != NULL;
                pMessageMap = (*pMessageMap->pfnGetBaseMap)()){
                    //在本类的消息处理中查找message
                    lpEntry = AfxFindMessageEntry(pMessageMap->lpEntries,message, 0, 0)
                    if(lpEntry){
                        goto LDispatch;
                    }
                }
                LDispatch:
                    mmf.pfn = lpEntry->pfn;
                    //调用pfn也就是OnCreate
            }
        }
    }
}

//运行时类信息机制: 程序运行过程中获知对象的类的相关信息（对象是否属于某个类）
ydog.IsKindOf(RUNTIME_CLASS(CDog)){
    CRuntimeClass* pClassThis = GetRuntimeClass();
    // 获取CDog头
    return pClassThis->IsDerivedFrom(RUNTIME_CLASS(CDog)){
        // this 是链表头，参数也是
        const CRuntimeClass* pClassThis = this;
        while (pClassThis != NULL){
            if (pClassThis == RUNTIME_CLASS(CDog))
                return TRUE;
        }
        return FALSE;       // walked to the top, no match
    }
}

// 动态创建机制
RUNTIME_CLASS(CDog)->CreateObject(){ //this CDog静态变量地址 链表头
    pObject = (*m_pfnCreateObject)(){
        return new CDog;
    }
    return pObject;
}

//WM_COMMAND 视图类->框架类->程序类
//程序类只能处理 WM_COMMAND 消息

theApp
    |-> m_pMainWnd == pFrame
        |-> m_pViewActive == pView

//CDocumnet 管理数据类：数据提取、转换、存取；与视图类进行交互的操作
// MVC 架构

1. 利用框架类对象地址（pFrame）调用LoadFrame函数，创建窗口
2. 在创立框架窗口的WM_CREATE消息时，动态创建视图类对象，并创建视图窗口
3. 在处理试图窗口的WM_CREATE消息时，将文档类对象和视图类对象关联在一起

CMyFrameWnd* pFrame = new CMyFrameWnd;
CMyDoc* pDoc = new CMyDoc;

CCreateContext cct;
cct.m_pNewViewClass = RUNTIME_CLASS(CMyView);  //静态变量
cct.m_pCurrentDoc = pDoc;  //文档类的对象地址

pFrame->LoadFrame(IDR_MENU1, WS_OVERLAPPEDWINDOW, NULL, &cct){
    Create(..., &cct){
        CreateEx(..., &cct){
            CREATESTRUCT cs;
            cs.lpCreateParams = &cct;
            CreateWindowEx(..., &cct); // 创建了主框架窗口
        }
    }
}

CFrameWnd::OnCreate(pcs){ //处理框架窗口的EM_CREATE参数
// pcs 是 CreateWindowEx 的十二个参数的地址 lpCreateParams === cct
    CCreateContext* pContext = (CCreateContext*)lpcs->lpCreateParams; //拿到了 cct
    OnCreateHelper(lpcs, pContext){
        OnCreateClient(lpcs, pContext){
            CreateView(pContext, AFX_IDW_PANE_FIRST){
                CWnd* pView = (CWnd*)pContext->m_pNewViewClass->CreateObject();
                //动态创建视图类对象并返回对象地址
                pView->Create(..., pContext){ //this是pView
                    CreateEx(..., (LPVOID)pContext){
                        CREATESTRUCT cs;
                        cs.lpCreateParams = pContext; //pContext == &cct
                        CreateWindowEx(..., pContext); // 创建视图窗口
                    }
                }
            }
        }
    }
}

//处理视图窗口的WM_CREATE消息
CView::OnCreate(pcs){
    CCreateContext* pContext = (CCreateContext*)lpcs->lpCreateParams;
    pContext->m_pCurrentDoc->AddView(pView){ // 以后this是pDoc
        m_viewList.AddTail(pView);//文档类用一个链表成员保存视图类对象地址
        pView->m_pDocument = this;//视图类对象用一个普通成员保存文档类地址
    }
}

theApp
    |-> m_pMainWnd == pFrame
        |-> m_pViewActive == pView // 活动视图类
            |-> m_pDocument == pDoc
                |-> m_viewList //所有视图类对象

//WM_COMMAND 视图类->文档类->框架类->程序类
//程序类只能处理 WM_COMMAND 消息

// 在 CWnd::OnWndMsg 与其他消息分道扬镳
OnCommand(wParam, lParam){ // this == pFrame
    CWnd::OnCommand(wParam, lParam){  //return 该函数
        CFrameWnd::OnCmdMsg(...){ //起点
            CView* pView = GetActiveView();  //m_pActiveView
            pView->OnCmdMsg(...){
                CWnd::OnCmdMsg(...){
                    CCmdTarget::OnCmdMsg(...){     // this == pView, 终点
                    // 遍历 CMyView/CView/CWnd 这个列表
                        for (pMessageMap = GetMessageMap(); pMessageMap->pfnGetBaseMap != NULL;
                            pMessageMap = (*pMessageMap->pfnGetBaseMap)()){
                            // 根据消息ID查找
                                lpEntry = AfxFindMessageEntry(pMessageMap->lpEntries, nMsg, nCode, nID);
                            }
                    }
                }
                m_pDocument->OnCmdMsg(...){
                    CDocument::OnCmdMsg(...){
                        CCmdTarget::OnCmdMsg(...){     // this == pDoc, 终点
                        // 下面开始循环遍历 CMyDoc/CDocument 
                            for (pMessageMap = GetMessageMap(); pMessageMap->pfnGetBaseMap != NULL;
                                pMessageMap = (*pMessageMap->pfnGetBaseMap)())
                                lpEntry = AfxFindMessageEntry(pMessageMap->lpEntries, nMsg, nCode, nID);
                        }
                    }
                }
            }
            CWnd::OnCmdMsg(...){
                // 此函数的 this 为 pFrame
                // 循环遍历 CMyFrame/CFrameWnd/CWnd
                for (pMessageMap = GetMessageMap(); pMessageMap->pfnGetBaseMap != NULL;
                    pMessageMap = (*pMessageMap->pfnGetBaseMap)())
            }
            CWinApp* pApp = AfxGetApp(); // 返回 &theApp
            pApp->OnCmdMsg(...){  // this == &theApp
            // 循环遍历 CMyWinApp/CWinApp/
                for (pMessageMap = GetMessageMap(); pMessageMap->pfnGetBaseMap != NULL;
                    pMessageMap = (*pMessageMap->pfnGetBaseMap)()){
                    // 在 CMyWinApp 中找到了！
                    lpEntry = AfxFindMessageEntry(pMessageMap->lpEntries, nMsg, nCode, nID);
                    // lpEntry->pfn 就是自己写的处理函数
                    return _AfxDispatchCmdMsg(this, nID, nCode,
                        lpEntry->pfn, pExtra, lpEntry->nSig, pHandlerInfo);
                }
            }
        }
    }
}

// 单文档架构
CMyWinApp *theApp
    |-> CDocManager* m_pDocManager  //文档管理类对象地址
        |-> m_templateList  //单文档模板类对象地址
            |-> CSingleDocTempalte *pTempalte
                |-> m_pOnlyDoc  //唯一的文档类对象地址
                |-> m_pDocClass //RUNTIME_CLASS(CMyDoc)
                |-> m_pFrameClass //RUNTIME_CLASS(CMyFrameWnd)
                |-> m_pViewClass //RUNTIME_CLASS(CMyView)

BOOL CMyWinApp::InitInstance() {
    CSingleDocTemplate* pTempale = new CSingleDocTemplate(IDR_MENU1,
        RUNTIME_CLASS(CMyDoc), RUNTIME_CLASS(CMyFrameWnd), RUNTIME_CLASS(CMyView)){
        CDocTemplate(nIDResource, pDocClass, pFrameClass, pViewClass){
            m_pDocClass = pDocClass;
            m_pFrameClass = pFrameClass;
            m_pViewClass = pViewClass;
        }
    }
    AddDocTemplate(pTempale){  // this == &theApp
        m_pDocManager = new CDocManager;
        m_pDocManager->AddDocTemplate(pTemplate)
    }
    // 前面比较简单，创建了一个框，后面的函数就开始操作
    OnFileNew(){  // this == &theApp
        m_pDocManager->OnFileNew(){  // this 是文档管理类对象
        // 列表本来是空的，去除的就是单文档模版类对象 pTemplate
            CDocTemplate* pTemplate = m_templateList.GetHead();
            pTemplate->OpenDocumentFile(NULL){ //this == &Template
                return OpenDocumentFile(lpszPathName, TRUE, bMakeVisible){
                    pDocument = CreateNewDocument(){ //this == &Template
                    // 动态创建机制，动态创建 CMyDoc
                        CDocument* pDocument = (CDocument*)m_pDocClass->CreateObject();
                        AddDocument(pDocument){  //this == &Template
                            CDocTemplate::AddDocument(pDoc);
                            m_pOnlyDoc = pDoc;
                        }
                    }
                    pFrame = CreateNewFrame(pDocument, NULL){  //this == &Template
                        CCreateContext context;
                        context.m_pCurrentFrame = pOther;
                        context.m_pCurrentDoc = pDoc;
                        context.m_pNewViewClass = m_pViewClass;  //RUNTIME_CLASS(CMyView)
                        // 动态创建框架类对象,返回对象地址
                        CFrameWnd* pFrame = (CFrameWnd*)m_pFrameClass->CreateObject();
                        pFrame->LoadFrame(..., &context)
                    }
                    // 上面的过程参考 MFCDoc 的 InitInstance 函数过程，发现是一样的
                    // 后续的过程和前面 MFCDoc 类是完全一样的
                }
            }
        }
    }
}

// 生成向导帮助生成最基本的框架
// 类向导帮助生成更多的类内代码

// 多文档视图架构可以管理多个文档
// CMDIFrameWnd/CMDIChildWnd/CWinApp/CView/CDocument
// CDocTemplate -> CultiDocTemplate // CDocManager

pFrame->LoadFrame(IDR_MENU1){
    CFrameWnd::LoadFrame(...){
        Create(...){
            CreateEx(...){  //进来很多次了
            // 创建主窗口程序
                PreCreateWindow(...);
                AfxHookWindowCreate(...);
                CreateWindowEx(...);//12个参数
            }
        }
    }
}

theApp
    |-> m_pDocManager // 文档管理类地址4
        |-> m_templateList //单文档模板类对象地址
            |-> CMultiDocTemplate* pTemplate
                |-> m_docList  //保存文档类的一个列表
                |-> m_pDocClass //RUNTIME_CLASS(CMyDoc)
                |-> m_pFrameClass //RUNTIME_CLASS(CMyFrameWnd)
                |-> m_pViewClass //RUNTIME_CLASS(CMyView)

BOOL CMyWinApp::InitInstance() {
    CMultiDocTemplate* pTemplate = new CMultiDocTemplate(IDR_MENU2,
        RUNTIME_CLASS(CMyDoc), RUNTIME_CLASS(CMyChild), RUNTIME_CLASS(CMyView)){
        CDocTemplate::CDocTemplate(UINT nIDResource, CRuntimeClass* pDocClass,
            CRuntimeClass* pFrameClass, CRuntimeClass* pViewClass){
            m_pDocClass = pDocClass;
            m_pFrameClass = pFrameClass;
            m_pViewClass = pViewClass;
        }
        m_docList
    }
    AddDocTemplate(pTemplate){
        m_pDocManager = new CDocManager;
        CDocManager::AddDocTemplate（）{
            m_templateList.AddTail(pTemplate)
        }
    }
// 创建文档类对象，创建子框架类对象，创建子框架窗口，创建视图窗口，文档类和视图类关联
    OnFileNew(){  // this == &theApp
        m_pDocManager->OnFileNew(){  // this 是文档管理类对象
        // 列表本来是空的，去除的就是多文档模版类对象 pTemplate
            CDocTemplate* pTemplate = m_templateList.GetHead();
            pTemplate->OpenDocumentFile(NULL){ //this == &Template
                return OpenDocumentFile(lpszPathName, TRUE, bMakeVisible){
                    pDocument = CreateNewDocument(){ //this == &Template
                    // 动态创建机制，动态创建 CMyDoc
                        CDocument* pDocument = (CDocument*)m_pDocClass->CreateObject();
                        AddDocument(pDocument){  //this == &Template
                            CDocTemplate::AddDocument(pDoc);
                            m_docList.AddTile(pDoc);
                        }
                    }
                    pFrame = CreateNewFrame(pDocument, NULL){  //this == &Template
                        CCreateContext context;
                        context.m_pCurrentFrame = pOther;
                        context.m_pCurrentDoc = pDoc;
                        context.m_pNewViewClass = m_pViewClass;  //RUNTIME_CLASS(CMyView)
                        // 动态创建框架类对象,返回对象地址
                        CFrameWnd* pFrame = (CFrameWnd*)m_pFrameClass->CreateObject();
                        pFrame->LoadFrame(..., &context)
                    }
                    // 上面的过程参考 MFCDoc 的 InitInstance 函数过程，发现是一样的
                    // 后续的过程和前面 MFCDoc 类是完全一样的
                }
            }
        }
    }
}

// CDC 绘图设备类  m_hDC / m_hAtrribDC 这两个成员变量保存了 HDC（绘图设备句柄）
// CPaintDC 封装了在WM_PAINT消息中绘图的绘图设备 / CClientDC 客户去绘图

void CMFCDrawView::OnPaint(){
    CPaintDC dc(pView){  //this 是 dc
    // 首先处理了一些消息
        Attach(::BeginPaint(pView->m_hWnd, &m_ps)){
            m_hDC = ::BeginPaint(pView->m_hWnd, &m_ps);
            SetAttribDC(m_hDC){
                m_hAttribDC = m_hDC; // 这个成员变量也保存了绘图设备句柄
            }
        }
        dc.Rectangle(...){ // 调用WINAPI
            return ::Rectangle(m_hDC, x1, y1, x2, y2);
        }
    }
}

// CGdiObject 绘图对象类
// m_hObject 绘图对象句柄
// CPen / CBrush / CFont / CBitmap

CPen pen(PS_SOLID, 2, RGB(255, 0, 0)){ // this == &pen, 构造一个类
    this->Attach(::CreatePen(nPenStyle, nWidth, crColor)){
        m_hObject = ::CreatePen(nPenStyle, nWidth, crColor);
    }
}

// 序列化机制：以二进制刘的形式读写硬盘文件

// CFile - 文件操作类，封装了关于文件读写操作
// CFile::Open
// CFile::Write/Read
// CFile::Close
// CFile::SeekToBegin / SeekToEnd / Seek

// CArchive 归档类，完成内存数据的读写操作

// 创建活打开文件         CFile::Open
// 定义归档类对象         CArchive ar;
// 数据序列化（存储、写）  ar<<数据
// 反序列化（加载、读）    ar>>数据
// 关闭归档类对象         ar.Close()
// 关闭文件               Cfile.CLose()

class CArchive{
    enmu Mode{store = 0, load = 1, bNoFlushOnDelete = 2, bNoByteSwap = 4};
    BOOL m_nMode;  //访问方式
    int m_nBufSize; // buff大小
    CFile* m_pFile;  //操作的文件对象
    BYTE* m_lpBufCur;  // 当前指向
    BYTE* m_lpBufMax; // 终止指向
    BYTE* m_lpBufStart;  // 开始指向
}
CFile file;
file.Open("file.txt", CFile::modeRead);
CArchive ar(&file, CArchive::load, 4096) == CArchive::CArchive(...){
    m_nMode = nMode;  // CArchive::load
    m_pFile = pFile;  // file.txt
    m_nBufSize = nBufSize;  // 4096
    m_lpBufStart = new BYTE[m_nBufSize];  // 首地址
    m_lpBufMax = m_lpBufStart + nBufSize;    // 尾地址
    m_lpBufCur = ((m_nMode & CArchive::load) != 0) ? m_lpBufMax : m_lpBufStart;  
    // 
}
long age = 18;
ar << age === CArchive::operator<<(LONG age){
    if (m_lpBufCur + sizeof(LONG) > m_lpBufMax) 
        Flush();   // 放不开，就从头开始写，那么头部就覆盖了
    *(UNALIGNED LONG*)m_lpBufCur = age; 
    m_lpBufCur += sizeof(LONG); 
    return *this;
}
float score = 88.5;
ar << score === CArchive::operator<<(float score){
    if (m_lpBufCur + sizeof(float) > m_lpBufMax) Flush();
    *(UNALIGNED float*)m_lpBufCur = f; m_lpBufCur += sizeof(float); return *this;
}
CString name = "zhangsan";
ar << name === CArchive& CArchive::operator<<(const ATL::CStringT<BaseType, StringTraits>& str)
{
    AfxWriteStringLength(*this, str.GetLength(), sizeof(BaseType) == sizeof(wchar_t)){
        ar << (...)nLength; // 以合适的长度输出的缓冲区
    }
    Write(str, nMax == str.GetLength()*sizeof(BaseType)){
    // 安全的 memcpy 
        UINT nTemp = min(nMax, (UINT)(m_lpBufMax - m_lpBufCur));
        Checked::memcpy_s(m_lpBufCur, (size_t)(m_lpBufMax - m_lpBufCur), lpBuf, nTemp);
        m_lpBufCur += nTemp;
    }
    return *this;
}  
ar.Close(){
    Flush(){
        m_pFile->Write(m_lpBufStart, ULONG(m_lpBufCur - m_lpBufStart));
        m_lpBufCur = m_lpBufStart;  // 再写数据，就从头开始写
    }
}
// 反序列化第一个数据的时候，将文件里的数据全都读取到缓冲区 ar 中
// 后面的反序列化直接读取 ar 

// 反序列化一个对象的要求
// CObject, DECLARE_SERIAL(theClass)/IMPLEMENT_SERIAL(theCLASS, baseClass, 1)
// 重写一个虚函数 Serialize()

CArchive ar(&file, CArchive::store, 4096);
CMyDoc data(18, 88.5, "Zhangsan");
ar << &data{
    operator<<(CArchive& ar, &data == const CObject* pOb){
        ar.WriteObject(pOb){
        // 文档类静态变量
            CRuntimeClass* pClassRef = pOb->GetRuntimeClass();
            WriteClass(pClassRef); // 将类的相关数据存入ar缓冲区
            ((CObject*)pOb)->Serialize(*this); // 这就是重写的虚函数
        }
        return ar; 
    }
}

CArchive ar(&file, CArchive::load, 4096);
CMyDoc* pdata = NULL;
ar >> pdata{
    CArchive& AFXAPI operator>>(CArchive& ar, CMyDoc*& pdata) { 
        pdata = (CMyDoc*)ar.ReadObject(RUNTIME_CLASS(CMyDoc)  == pClassRefRequested){
            // 从文件中读取累的类的相关信息，和静态变量中的信息比对，相同就返回读取的静态变量
            CRuntimeClass* pClassRef = ReadClass(pClassRefRequested, &nSchema, &obTag);
            // 动态创建 CMyDoc 类对象
            CObject* pOb = pClassRef->CreateObject();
            // 进入自己写的代码
            pOb->Serialize(*this); 
            return pOb;
        }
        return ar; 
    }
}

// 无模式的对话框
// CDialog / CWinApp

// 进入入口函数
WinMain(...){
    AfxWinMain(hInstance, hPrevInstance, lpCmdLine, nCmdShow){
    // &theApp
        CWinThread* pThread = AfxGetThread();
        CWinApp* pApp = AfxGetApp();
        // 调用应用程序类的虚函数，初始化工作
        pApp->InitApplication(){}
        pThread->InitInstance(){  // 自己的代码:创建无模式对话框
            CMyDlg* pdlg = new CMyDlg;
            pdlg->Create(IDD_DIALOG1){ // this == pdlg
                CDialog::Create(MAKEINTRESOURCE(IDD_DIALOG1)...){
                    HRSRC hResource = ::FindResource(hInst, lpszTemplateName, RT_DIALOG);
                    HGLOBAL hTemplate = LoadResource(hInst, hResource);
                    // 以上查找并加载对话框资源
                    CreateIndirect(hTemplate, pParentWnd, hInst){
                        LPCDLGTEMPLATE lpDialogTemplate = LockResource(hDialogTemplate);
                        CreateIndirect(lpDialogTemplate, pParentWnd, NULL, hInst){
                            CreateDlgIndirect(lpDialogTemplate, pParentWnd, hInst){
                                hWnd = ::CreateDialogIndirect(hInst, lpDialogTemplate, pParentWnd->GetSafeHwnd(), AfxDlgProc);
                                // 以间接模式创建无模式对话框
                            }
                        }
                    }
                }
            }
        }
        pThread->Run(){//this == &theApp，包含消息循环
            CWinThread::Run(){
                for (;;){
                // 没有消息做空闲处理
                    while(!::PeekMessage()...){
                        OnIdle(...)
                    }
                    // 有消息的情况下
                    do{
                        if (!PumpMessage(){
                            AfxInternalPumpMessage(){
                            // 抓到 WM_QUIT 返回 FALSE 执行善后处理
                                if(!::GetMessage()){
                                    ...
                                    return FLASE;
                                }
                                // 没有抓到，那应该做消息处理
                                ::TranslateMessage(&(pState->m_msgCur));
                                ::DispatchMessage(&(pState->m_msgCur));
                            }
                        })
                            return ExitInstance(); //虚函数
                    }while(PeekMessage())
                }
            }
        }
    }
}

// CDialog::OnOK() 对 IDOK 的处理
CDialog::OnOK(){
    EndDialog(IDOK){
        ::EndDialog(m_hWnd, nResult);
        // 不能销毁无模式对话框，只能隐藏
    } 
}

// 模式对话框
// 执行过程
// 和上面无模式对话框几乎一样，直接拿来改一改
// 进入入口函数
WinMain(...){
    AfxWinMain(hInstance, hPrevInstance, lpCmdLine, nCmdShow){
    // &theApp
        CWinThread* pThread = AfxGetThread();
        CWinApp* pApp = AfxGetApp();
        // 调用应用程序类的虚函数，初始化工作
        pApp->InitApplication(){}
        pThread->InitInstance(){  // 自己的代码:创建模式对话框
            CMyDlg dlg  == CDialog(IDD){  // 栈空间,生命周期很长，因为 doModal 处理消息
                m_lpszTemplateName = MAKEINTRESOURCE(IDD);
                // 将对话框资源ID保存到dlg的一个成员中
            }
            m_pMainWnd = &dlg;
            dlg.DoModal(){
            // 查找加载锁定对话框资源，这是创建无模式的对话框
                HRSRC hResource = ::FindResource(hInst, m_lpszTemplateName, RT_DIALOG);
                hDialogTemplate = LoadResource(hInst, hResource);
                lpDialogTemplate = (LPCDLGTEMPLATE)LockResource(hDialogTemplate);
                // 获取对话框的窗口 也就是父窗口
                HWND hWndParent = PreModal();
                // 将父窗口设置为不可用
                ::EnableWindow(hWndParent, FALSE);
                // 钩子函数
                AfxHookWindowCreate(this);
                // 间接方式创建无模式对话框
                CreateRunDlgIndirect(){
                    CWnd::CreateRunDlgIndirect(){
                        RunModalLoop(dwFlags){ //this == &dlg
                            for (;;){  // 消息循环
                                while(!::PeekMessage()){/*空闲处理*/}
                                // 有消息
                                do {
                                    AfxPumpMessage();  // 里面有消息循环的相关函数
                                    if (!ContinueModal() == m_nFlags & WF_CONTINUEMODAL;)
                                        // 会给 m_nFlags 重新复制
                                        goto ExitModal;
                                }while(::PeekMessage())
                            }
                            ExitModal:
                                return m_nModalResult;
                        }
                    }
                    if (bEnableParent)  // 父窗口设置为可用
                        ::EnableWindow(hWndParent, TRUE);
                    DestroyWindow();
                    return m_nModalResult;
                }
            }
        }
    }
}

// CDialog::OnOK() 对 IDOK 的处理
CDialog::OnOK(){  // this == &dlg
    EndDialog(IDOK){
        EndModalLoop(IDOK){
            m_nModalResult = IDOK;  // == 1
            m_nFlags &= ~WF_CONTINUEMODAL;  // 8 & WF_CONTINUEMODAL == 0
        }
        ::EndDialog(m_hWnd, nResult);
        // 不能销毁无模式对话框，只能隐藏
        return FALSE;
    }
    if (!pThread->InitInstance()){
        goto ... // 不执行 pThread->Run()
    }
}

CDialog::OnOK(){
// 和上面一样，付给的是 IDCANCEL
    m_nModalResult = IDCANCEL;  // == 2
}

// 控件 ， 对象和控件的绑定
// 控件和数据类的对象绑定，可以进行数据交换
// 如果和控件类对象绑定，对象就可以代表整个控件

// 和数据类绑定
// 重写父成员虚函数 DoDataExchange，程序刚启动就调用一次，数据交互和控件绑定就做了一次
// DDX_XXX 实现数据交互

// 如果想实现数据交互
// UpdateData(TRUE)  : 控件->变量   实际上调用了 DoDataExchange()
// UpdateData(FALSE) : 控件<-变量

// 和数据类绑定
// 重写父成员虚函数 DoDataExchange
// DDX_XXX 实现控件句柄和控件类型对象绑定

// 控件消息的处理
// WM_COMMAND
// LOWORD(wParam)   菜单项ID，控件ID
// HIWORD(wParam)   菜单项 为0；控件 通知码（控件发生的事情）

// 控件的学习
// 控件如何与数据类对象绑定  需要做数据交换的控件
// 控件如何与控件类对象绑定  需要处理消息的控件
// 控件的消息如何处理

// Button CButton
// 编辑框 CEdit类 WM_COMMAND消息 EN_CHANGE通知码
// 复选框 CButton类 GetCheck() SetCheck()操作 WM_COMMAND消息 BN_CLICKED通知码
// 复选框打开推送外观 多态按钮
// 单选框 CButton类 GetCheck() SetCheck()操作 WM_COMMAND消息 BN_CLICKED通知码
// 单选框分组使用 才能使用类向导 CWnd::SetWindowsText()
// 图像静态框 CStatic::SetIcon / CStatic::SetBitmap

// 组合框：简单/下拉式/下拉列表 CComboBox::AddString 
// DeleteString ResetContent 删除
// GetCurSel SetCurSet 当前项
// GetLBText 获取选中项文本 SetItemData GetItemData 设置附加数据
// WM_COMMAND 选择项发生变化 CBN_SELCHANGE 文本内容 CBN_EDITCHANGE 除了下拉列表都支持

// CListBox ≈ CComboBox - 选择框

// 滑块控件 CSliderCtrl 
// SetRange / SetPos / GetPos
// 滑块位置改变 WM_COMMAND 消息，通知码 NM_CUSTOMDRAW

// 进度条控件：CProgressCtrl ≈ CSliderCtrl

// 文件搜索类 CFileFind：封装了文件遍历操作
// CFileFind::FindFile 开启查找，但并不执行查找
// CFileFind::FindNectFile 找当前文件，返回下一个文件是否存在，将找到的文件保存到了对象成员中
// CFileFInd::GetFileName / GetFilePath / IsDirectory / IsDots / Close

// 列表控件  CListCtrl类 ：Cwnd 
// 风格：图标 小图标 列表 报表（详细信息）  CWnd::ModifyStyle()
// CListCtrl::InsertItem / DeleteItem / DeleteAllItem / InsertColumn / SetItemText
// 设置附加数据：SetItemData GetItemData 实例中可以用来保存路径
// 列表空间被双击 发出 WM_COMMAND 消息，通知码：NM_DBLCLK

// 树控件  CTreeCtrl
// CTreeCtrl InsertItem / DeleteItem DeleteAllItems / GetSeletedItem / GetItemText
// SetItemHeight / SetImageList

```

## 三、工程配置备忘

1. 在控制台或者是空项目中使用 MFC，需要在项目属性中配置如下内容：
   - `_WINDOWS`
   - `MFC`
   - 多字节字符集
   - Windows 子系统
2. 使用 MFC 静态库可以 F11 进入代码内部，但生成的可执行文件较大；动态库复用系统内部库，体积小，但不可直接进入库源码调试。
