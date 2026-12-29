---
title: "Notes: Hands-on ML with Sklearn & TF — Chapter 5"
date: 2017-06-06
tags: ["ML", "Python", "Notes"]
description: "《Hands-on ML with Sklearn & TF》第 5 章实战笔记：支持向量机（SVM）硬/软间隔分类、多项式与高斯 RBF 核技巧、SVM 回归、对偶优化推导与 Hinge 损失函数。"
---

> 本文同时发表在 [博客园 — Notes ： 《Hands-on ML with Sklearn & TF》 Chapter 5](https://www.cnblogs.com/yaoz/p/6954262.html)。

支持向量机（Support Vector Machine，SVM）是一类功能强大且通用性极高的机器学习模型，能够胜任**线性/非线性分类**、**回归**乃至**异常值检测**任务，尤其适合**结构复杂但规模偏中小型**的数据集。

## 线性 SVM 分类（Linear SVM Classification）

线性 SVM 的核心思想不仅仅是找到一条能够正确切分两类样本的直线，而是要拟合出一条**尽可能宽的“街道”**（即最大间隔分类，Large Margin Classification）：

- **支持向量（Support Vectors）**：位于街道边缘之外的样本不会影响决策边界（Decision Boundary）；真正决定边界位置的，只有落在街道边缘上的那些样本，称为**支持向量**。
- **特征缩放敏感**：SVM 对特征量纲非常敏感，训练前务必进行标准化处理（如 `StandardScaler`）。

### 软间隔分类（Soft Margin Classification）

严格要求所有样本都落在街道之外且分类正确的策略称为**硬间隔分类（Hard Margin Classification）**。它存在两个明显局限：

1. 仅适用于严格线性可分的数据；
2. 对异常值（Outliers）极其敏感。

为了提升泛化能力，实际中通常采用**软间隔分类**：允许少量样本落入街道内部甚至越界，通过超参数 $C$ 在“街道更宽”与“间隔违例更少”之间取得平衡——**$C$ 越小，街道越宽，正则化越强**；$C$ 越大，对违例的惩罚越重，边界越紧凑。

在 Scikit-Learn 中使用 `LinearSVC` 对鸢尾花（Iris）数据集进行二分类：

```python
import numpy as np
from sklearn import datasets
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import LinearSVC

iris = datasets.load_iris()
X = iris["data"][:, (2, 3)]               # 花瓣长度、花瓣宽度
y = (iris["target"] == 2).astype(np.float64)  # 是否为 Iris-Virginica

svm_clf = Pipeline((
    ("scaler", StandardScaler()),
    ("linear_svc", LinearSVC(C=1, loss="hinge")),
))

svm_clf.fit(X, y)
svm_clf.predict([[5.5, 1.7]])  # 注意：SVM 默认直接输出类别，不输出概率
# array([1.])
```

除了 `LinearSVC`，还可以用带线性核的 `SVC` 或基于随机梯度下降的 `SGDClassifier` 实现线性 SVM：

```python
from sklearn.svm import SVC
from sklearn.linear_model import SGDClassifier

svc_clf = Pipeline((
    ("scaler", StandardScaler()),
    ("svc", SVC(kernel="linear", C=1)),
))

m = len(X)
C = 1
sgd_clf = Pipeline((
    ("scaler", StandardScaler()),
    ("sgd", SGDClassifier(loss="hinge", alpha=1 / (m * C))),
))

svc_clf.fit(X, y)
sgd_clf.fit(X, y)
print(svc_clf.predict([[5.5, 1.7]]), sgd_clf.predict([[5.5, 1.7]]))
# [1.] [1.]
```

三种线性实现的使用要点：

- **收敛与规模**：`SGDClassifier` 收敛较慢，但支持核外训练，适合超大规模数据集与在线分类任务；`SVC(kernel="linear")` 在大数据集上通常更慢。
- **偏置正则化**：`LinearSVC` 会对偏置项（bias）施加正则化，因此应先对训练集减去均值（使用 `StandardScaler` 会自动完成这一步）。
- **参数建议**：显式设置 `loss="hinge"`；除非特征数大于样本数，否则建议将 `dual=False` 以获得更高性能。

## 非线性 SVM 分类（Nonlinear SVM Classification）

现实中的许多数据集并非线性可分。处理非线性问题最直接的思路，是构造高阶特征（如多项式特征），将原空间中线性不可分的数据映射到更高维的特征空间中，使其变得线性可分。

### 多项式特征分类

以经典的 `make_moons` 双月牙数据集为例，先通过 `PolynomialFeatures(degree=3)` 升维，再交给 `LinearSVC` 拟合：

```python
import matplotlib.pyplot as plt
from sklearn.datasets import make_moons
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import PolynomialFeatures, StandardScaler
from sklearn.svm import LinearSVC

X, y = make_moons(n_samples=100, noise=0.15, random_state=42)

polynomial_svm_clf = Pipeline((
    ("poly_features", PolynomialFeatures(degree=3)),
    ("scaler", StandardScaler()),
    ("svm_clf", LinearSVC(C=10, loss="hinge")),
))
polynomial_svm_clf.fit(X, y)


def plot_predictions(clf, axes):
    x0s = np.linspace(axes[0], axes[1], 100)
    x1s = np.linspace(axes[2], axes[3], 100)
    x0, x1 = np.meshgrid(x0s, x1s)
    X_grid = np.c_[x0.ravel(), x1.ravel()]
    y_pred = clf.predict(X_grid).reshape(x0.shape)
    y_decision = clf.decision_function(X_grid).reshape(x0.shape)
    plt.contourf(x0, x1, y_pred, cmap=plt.cm.brg, alpha=0.2)
    plt.contourf(x0, x1, y_decision, cmap=plt.cm.brg, alpha=0.1)


def plot_datasets(X, y, axes):
    plt.plot(X[:, 0][y == 0], X[:, 1][y == 0], "bs")
    plt.plot(X[:, 0][y == 1], X[:, 1][y == 1], "g^")
    plt.axis(axes)
    plt.grid(True, which="both")
    plt.xlabel(r"$x_1$", fontsize=10)
    plt.ylabel(r"$x_2$", fontsize=10, rotation=0)


plot_predictions(polynomial_svm_clf, [-1.5, 2.5, -1, 1.5])
plot_datasets(X, y, [-1.5, 2.5, -1, 1.5])
plt.show()
```

![多项式特征线性 SVM 在 make_moons 数据集上的决策边界](./01.png)

> 调参技巧：寻找最优超参数组合时通常使用网格搜索（Grid Search）——先进行大步长的粗略搜索锁定大致区间，再在局部做精细搜索。

### 相似度特征与高斯 RBF 核（Gaussian RBF Kernel）

另一种处理非线性数据的思路是添加**相似度特征（Similarity Features）**：通过相似度函数衡量每个样本与特定**地标（Landmark）**的接近程度。最常用的相似度函数是**高斯径向基函数（Gaussian Radial Basis Function，RBF）**：

$$
\phi_\gamma(\mathbf{x}, \ell) = \exp\!\left(-\gamma \|\mathbf{x} - \ell\|^2\right)
$$

其中 $\|\mathbf{x} - \ell\|$ 表示样本 $\mathbf{x}$ 到地标 $\ell$ 的欧氏距离。利用各样本到地标的相似度即可构造出全新的特征空间（并替代原始特征）。

选择地标最直接的做法，是在数据集中**每一个样本所在的位置都创建一个地标**。但当训练集规模很大时，显式构造 $m \times m$ 维特征矩阵的计算与内存开销极高。

SVM 的精妙之处在于**核技巧（Kernel Trick）**：无需真的在内存中生成高维相似度特征，即可直接获得与显式添加特征完全等价的分类效果：

```python
from sklearn.svm import SVC

gamma1, gamma2 = 0.1, 5
C1, C2 = 0.001, 1000
hyperparams = (gamma1, C1), (gamma1, C2), (gamma2, C1), (gamma2, C2)

svm_clfs = []
for gamma, C in hyperparams:
    rbf_kernel_svm_clf = Pipeline((
        ("scaler", StandardScaler()),
        ("svm_clf", SVC(kernel="rbf", gamma=gamma, C=C)),
    ))
    rbf_kernel_svm_clf.fit(X, y)
    svm_clfs.append(rbf_kernel_svm_clf)

plt.figure(figsize=(14, 9))
for i, svm_clf in enumerate(svm_clfs):
    plt.subplot(221 + i)
    plot_predictions(svm_clf, [-1.5, 2.5, -1, 1.5])
    plot_datasets(X, y, [-1.5, 2.5, -1, 1.5])
    gamma, C = hyperparams[i]
    plt.title(r"$\gamma = {}, C = {}$".format(gamma, C), fontsize=10)
plt.show()
```

![不同 gamma 与 C 超参数下高斯 RBF 核 SVM 的决策边界对比](./02.png)

从上图可以直观看出 $\gamma$ 与 $C$ 对模型复杂度的调节作用（二者类似，均起正则化作用）：

- **$\gamma$ 增大**：钟形曲线变窄，单个样本的影响范围变小，决策边界更不规则、更贴合单个样本（容易过拟合）；
- **$\gamma$ 减小**：钟形曲线变宽，单个样本的影响范围变大，决策边界更加平滑（倾向欠拟合）；
- 若模型过拟合，应调小 $\gamma$ 或 $C$；若欠拟合，则增大它们。

### 核函数选型与计算复杂度

除线性核、多项式核与高斯 RBF 核之外，其余核函数大多面向特定领域。例如在文本分类或 DNA 序列分析中，常会使用**字符串核（String Kernels）**，如字符串子序列核（String Subsequence Kernel）或基于编辑距离（Levenshtein Distance）构造的核函数。

**经验选型顺序：**

1. **优先尝试线性核**：`LinearSVC` 速度远快于 `SVC(kernel="linear")`，尤其当训练集规模较大或特征维数很高时；
2. **数据规模不大时尝试高斯 RBF 核**：在绝大多数非线性任务中都是极佳的默认起点；
3. **算力与时间充裕时再做扩展**：结合交叉验证与网格搜索尝试其他核函数（特别是针对特定数据结构的专用核）。

三种常用分类器实现的复杂度与特性对比如下：

| 类名 | 时间复杂度 | 核外训练（Out-of-core） | 需要特征缩放 | 支持核技巧 |
| --- | --- | --- | --- | --- |
| `LinearSVC` | $O(m \times n)$ | 否 | 是 | 否 |
| `SGDClassifier` | $O(m \times n)$ | 是 | 是 | 否 |
| `SVC` | $O(m^2 \times n)$ 至 $O(m^3 \times n)$ | 否 | 是 | 是 |

## SVM 回归（SVM Regression）

SVM 同样可以用于线性与非线性回归，只是优化目标恰好与分类**反转**：分类希望尽可能让样本远离街道，而 SVM 回归要在限制间隔违例的前提下，让**尽可能多的样本落在街道内部**。街道的宽度由超参数 $\epsilon$ 控制，落在街道内部的新样本不会影响模型预测（即 $\epsilon$-不敏感特性）。

在 Scikit-Learn 中，线性回归使用 `LinearSVR`，非线性回归可使用带多项式/RBF 核的 `SVR`：

```python
import numpy.random as rnd
from sklearn.svm import LinearSVR, SVR

rnd.seed(42)
m = 50
X = 2 * rnd.rand(m, 1)
y = (4 + 3 * X + rnd.randn(m, 1)).ravel()

# 线性 SVM 回归
svm_reg = LinearSVR(epsilon=1.5)
svm_reg.fit(X, y)

# 二次多项式核 SVM 回归
svm_poly_reg = SVR(kernel="poly", degree=2, C=100, epsilon=0.1)
svm_poly_reg.fit(X, y)
```

对比 $\epsilon = 1.5$ 与 $\epsilon = 0.5$ 时的拟合街道与支持向量分布（回归中的支持向量是落在街道边缘及外部的样本）：

```python
svm_reg1 = LinearSVR(epsilon=1.5)
svm_reg2 = LinearSVR(epsilon=0.5)
svm_reg1.fit(X, y)
svm_reg2.fit(X, y)


def find_support_vectors(svm_reg, X, y):
    y_pred = svm_reg.predict(X)
    off_margin = np.abs(y - y_pred) >= svm_reg.epsilon
    return np.argwhere(off_margin)


svm_reg1.support_ = find_support_vectors(svm_reg1, X, y)
svm_reg2.support_ = find_support_vectors(svm_reg2, X, y)


def plot_svm_regression(svm_reg, X, y, axes):
    x1s = np.linspace(axes[0], axes[1], 100).reshape(100, 1)
    y_pred = svm_reg.predict(x1s)
    plt.plot(x1s, y_pred, "k-", linewidth=2, label=r"$\hat{y}$")
    plt.plot(x1s, y_pred + svm_reg.epsilon, "k--")
    plt.plot(x1s, y_pred - svm_reg.epsilon, "k--")
    plt.scatter(X[svm_reg.support_], y[svm_reg.support_], s=180, facecolors="#FFAAAA")
    plt.plot(X, y, "bo")
    plt.xlabel(r"$x_1$", fontsize=18)
    plt.legend(loc="upper left", fontsize=18)
    plt.axis(axes)


eps_x1 = 1
eps_y_pred = svm_reg1.predict([[eps_x1]])

plt.figure(figsize=(9, 4))
plt.subplot(121)
plot_svm_regression(svm_reg1, X, y, [0, 2, 3, 11])
plt.title(r"$\epsilon = {}$".format(svm_reg1.epsilon), fontsize=18)
plt.ylabel(r"$y$", fontsize=18, rotation=0)
plt.annotate(
    "",
    xy=(eps_x1, eps_y_pred),
    xycoords="data",
    xytext=(eps_x1, eps_y_pred - svm_reg1.epsilon),
    textcoords="data",
    arrowprops={"arrowstyle": "<->", "linewidth": 1.5},
)
plt.text(0.91, 5.6, r"$\epsilon$", fontsize=20)

plt.subplot(122)
plot_svm_regression(svm_reg2, X, y, [0, 2, 3, 11])
plt.title(r"$\epsilon = {}$".format(svm_reg2.epsilon), fontsize=18)
plt.show()
```

![不同 epsilon 宽度下的线性 SVM 回归拟合与支持向量对比](./03.png)

## 底层原理（Under the Hood）

### 决策函数与预测

线性 SVM 分类器通过计算决策函数 $\mathbf{w}^T \mathbf{x} + b = w_1 x_1 + \cdots + w_n x_n + b$ 来预测新样本的类别（其中 $\mathbf{w}$ 为权重向量，$b$ 为偏置项）：

$$
\hat{y} =
\begin{cases}
0, & \text{if } \mathbf{w}^T \mathbf{x} + b < 0 \\
1, & \text{if } \mathbf{w}^T \mathbf{x} + b \ge 0
\end{cases}
$$

训练一个线性 SVM 分类器，本质上就是寻找权重 $\mathbf{w}$ 和偏置 $b$，在避免或限制间隔违例的前提下，使决策边界两侧的间隔尽可能宽。从三维视角看，决策函数是一张倾斜平面，间隔边界对应 $h = \pm 1$ 与零平面的投影线——权重向量 $\|\mathbf{w}\|$ 越小，平面越平缓，间隔也就越宽：

```python
from mpl_toolkits.mplot3d import Axes3D

iris = datasets.load_iris()
X = iris["data"][:, (2, 3)]
y = (iris["target"] == 2).astype(np.float64)


def plot_3D_decision_function(ax, w, b, x1_lim=[4, 6], x2_lim=[0.8, 2.8]):
    x1_in_bounds = (X[:, 0] > x1_lim[0]) & (X[:, 0] < x1_lim[1])
    X_crop = X[x1_in_bounds]
    y_crop = y[x1_in_bounds]
    x1s = np.linspace(x1_lim[0], x1_lim[1], 20)
    x2s = np.linspace(x2_lim[0], x2_lim[1], 20)
    x1, x2 = np.meshgrid(x1s, x2s)
    xs = np.c_[x1.ravel(), x2.ravel()]
    df = (xs.dot(w) + b).reshape(x1.shape)

    boundary_x2s = -x1s * (w[0] / w[1]) - b / w[1]
    margin_x2s_1 = -x1s * (w[0] / w[1]) - (b - 1) / w[1]
    margin_x2s_2 = -x1s * (w[0] / w[1]) - (b + 1) / w[1]

    ax.plot_surface(x1s, x2, 0, color="b", alpha=0.2, cstride=100, rstride=100)
    ax.plot(x1s, boundary_x2s, 0, "k-", linewidth=2, label=r"$h=0$")
    ax.plot(x1s, margin_x2s_1, 0, "k--", linewidth=2, label=r"$h=\pm 1$")
    ax.plot(x1s, margin_x2s_2, 0, "k--", linewidth=2)
    ax.plot(X_crop[:, 0][y_crop == 1], X_crop[:, 1][y_crop == 1], 0, "g^")
    ax.plot_wireframe(x1, x2, df, alpha=0.3, color="k")
    ax.plot(X_crop[:, 0][y_crop == 0], X_crop[:, 1][y_crop == 0], 0, "bs")
    ax.axis(x1_lim + x2_lim)
    ax.text(4.5, 2.5, 3.8, "Decision function $h$", fontsize=15)
    ax.set_xlabel("Petal length", fontsize=15)
    ax.set_ylabel("Petal width", fontsize=15)
    ax.set_zlabel(r"$h = \mathbf{w}^T \cdot \mathbf{x} + b$", fontsize=18)
    ax.legend(loc="upper left", fontsize=16)


svm_clf2 = LinearSVC(C=10, loss="hinge")
svm_clf2.fit(X, y)

fig = plt.figure(figsize=(11, 6))
ax1 = fig.add_subplot(111, projection="3d")
plot_3D_decision_function(ax1, w=svm_clf2.coef_[0], b=svm_clf2.intercept_[0])
plt.show()
```

![线性 SVM 决策函数与间隔边界的三维可视化](./04.png)

### 训练目标：硬间隔与软间隔

令负类样本标签 $t^{(i)} = -1$、正类样本标签 $t^{(i)} = +1$。对于**硬间隔**分类器，要求所有样本均位于间隔之外且分类正确，即：

$$
t^{(i)}\!\left(\mathbf{w}^T \mathbf{x}^{(i)} + b\right) \ge 1, \quad i = 1, 2, \dots, m
$$

最大化间隔等价于最小化权重范数 $\|\mathbf{w}\|$。为了便于求导（$\|\mathbf{w}\|$ 在 $\mathbf{w} = \mathbf{0}$ 处不可微），转而最小化 $\frac{1}{2}\mathbf{w}^T \mathbf{w} = \frac{1}{2}\|\mathbf{w}\|^2$，得到**硬间隔线性 SVM 优化问题**：

$$
\begin{aligned}
\min_{\mathbf{w}, b} \quad & \frac{1}{2} \mathbf{w}^T \mathbf{w} \\
\text{s.t.} \quad & t^{(i)}\!\left(\mathbf{w}^T \mathbf{x}^{(i)} + b\right) \ge 1, \quad i = 1, 2, \dots, m
\end{aligned}
$$

为了得到**软间隔**分类器，为每个样本引入一个**松弛变量（Slack Variable）** $\zeta^{(i)} \ge 0$，用来衡量第 $i$ 个样本允许违反间隔边界的程度。此时存在两个相互矛盾的目标：

- 使 $\frac{1}{2}\mathbf{w}^T\mathbf{w}$ 尽可能小（斜率更小，街道更宽）；
- 使 $\sum \zeta^{(i)}$ 尽可能小（间隔违例尽可能少）。

超参数 $C$ 正是用于平衡这两项的权重，由此得到**软间隔线性 SVM 优化问题**：

$$
\begin{aligned}
\min_{\mathbf{w}, b, \boldsymbol{\zeta}} \quad & \frac{1}{2} \mathbf{w}^T \mathbf{w} + C \sum_{i=1}^{m} \zeta^{(i)} \\
\text{s.t.} \quad & t^{(i)}\!\left(\mathbf{w}^T \mathbf{x}^{(i)} + b\right) \ge 1 - \zeta^{(i)} \quad \text{且} \quad \zeta^{(i)} \ge 0, \quad i = 1, 2, \dots, m
\end{aligned}
$$

### 二次规划（Quadratic Programming）

硬间隔与软间隔问题都属于带线性不等式约束的凸二次优化问题，即**二次规划（QP）问题**。其标准形式为：

$$
\begin{aligned}
\min_{\mathbf{p}} \quad & \frac{1}{2} \mathbf{p}^T \mathbf{H} \mathbf{p} + \mathbf{f}^T \mathbf{p} \\
\text{s.t.} \quad & \mathbf{A} \mathbf{p} \le \mathbf{b}
\end{aligned}
$$

其中各参数维度含义如下：

- $\mathbf{p}$：$n_p$ 维参数向量（待优化的参数数量）；
- $\mathbf{H}$：$n_p \times n_p$ 维矩阵；
- $\mathbf{f}$：$n_p$ 维向量；
- $\mathbf{A}$：$n_c \times n_p$ 维矩阵（$n_c$ 为约束条件个数）；
- $\mathbf{b}$：$n_c$ 维约束边界向量。

将上述参数构造完毕后，直接传入现成的 QP 求解器即可求得硬间隔或软间隔线性 SVM 的最优解。

### 对偶问题（The Dual Problem）

给定一个带约束的优化问题（称为**原问题，Primal Problem**），通常可以推导出一个与之紧密关联的**对偶问题（Dual Problem）**。对偶问题的解通常给出原问题最优值的下界，但在满足强对偶条件时二者具有完全相同的解——SVM 正满足这一条件。

线性 SVM 的**对偶形式**如下：

$$
\begin{aligned}
\min_{\boldsymbol{\alpha}} \quad & \frac{1}{2} \sum_{i=1}^{m} \sum_{j=1}^{m} \alpha^{(i)} \alpha^{(j)} t^{(i)} t^{(j)} {\mathbf{x}^{(i)}}^T \mathbf{x}^{(j)} - \sum_{i=1}^{m} \alpha^{(i)} \\
\text{s.t.} \quad & \alpha^{(i)} \ge 0, \quad i = 1, 2, \dots, m
\end{aligned}
$$

求得最优对偶变量 $\hat{\boldsymbol{\alpha}}$ 后，可通过下式还原原问题的权重向量 $\hat{\mathbf{w}}$ 与偏置 $\hat{b}$（其中 $n_s$ 为支持向量个数，即满足 $\hat{\alpha}^{(i)} > 0$ 的样本数）：

$$
\begin{aligned}
\hat{\mathbf{w}} &= \sum_{i=1}^{m} \hat{\alpha}^{(i)} t^{(i)} \mathbf{x}^{(i)} \\
\hat{b} &= \frac{1}{n_s} \sum_{\substack{i=1 \\ \hat{\alpha}^{(i)} > 0}}^{m} \left(1 - t^{(i)}\!\left(\hat{\mathbf{w}}^T \mathbf{x}^{(i)}\right)\right)
\end{aligned}
$$

### 核化 SVM（Kernelized SVM）

> **核函数（Kernel）**是指仅基于原始向量 $\mathbf{a}$ 和 $\mathbf{b}$ 即可直接计算高维特征内积 $\phi(\mathbf{a})^T \phi(\mathbf{b})$ 的函数，而无需显式计算（甚至无需知晓）特征变换 $\phi$ 本身。

常见核函数汇总如下：

$$
\begin{aligned}
\text{Linear}: \quad & K(\mathbf{a}, \mathbf{b}) = \mathbf{a}^T \mathbf{b} \\
\text{Polynomial}: \quad & K(\mathbf{a}, \mathbf{b}) = (\gamma \mathbf{a}^T \mathbf{b} + r)^d \\
\text{Gaussian RBF}: \quad & K(\mathbf{a}, \mathbf{b}) = \exp\!\left(-\gamma \|\mathbf{a} - \mathbf{b}\|^2\right) \\
\text{Sigmoid}: \quad & K(\mathbf{a}, \mathbf{b}) = \tanh(\gamma \mathbf{a}^T \mathbf{b} + r)
\end{aligned}
$$

根据 **Mercer 定理**，只要函数 $K(\mathbf{a}, \mathbf{b})$ 满足若干数学条件（如连续性、对称性等），就必然存在对应的映射函数 $\phi$ 使得 $K(\mathbf{a}, \mathbf{b}) = \phi(\mathbf{a})^T \phi(\mathbf{b})$。因此即使不知道 $\phi$ 的具体表达式，也可以合法地将 $K$ 用作核函数。

在预测阶段，由于 $\hat{\mathbf{w}}$ 中包含难以显式计算的高维映射 $\phi(\mathbf{x})$，可将 $\hat{\mathbf{w}}$ 的对偶表达式直接代入决策函数与偏置计算中，全部化归为核函数在支持向量（$\hat{\alpha}^{(i)} > 0$）上的求和：

$$
\begin{aligned}
h_{\hat{\mathbf{w}}, \hat{b}}\!\left(\phi(\mathbf{x}^{(n)})\right)
&= \hat{\mathbf{w}}^T \phi(\mathbf{x}^{(n)}) + \hat{b} \\
&= \left(\sum_{i=1}^{m} \hat{\alpha}^{(i)} t^{(i)} \phi(\mathbf{x}^{(i)})\right)^T \phi(\mathbf{x}^{(n)}) + \hat{b} \\
&= \sum_{i=1}^{m} \hat{\alpha}^{(i)} t^{(i)} \left(\phi(\mathbf{x}^{(i)})^T \phi(\mathbf{x}^{(n)})\right) + \hat{b} \\
&= \sum_{\substack{i=1 \\ \hat{\alpha}^{(i)} > 0}}^{m} \hat{\alpha}^{(i)} t^{(i)} K\!\left(\mathbf{x}^{(i)}, \mathbf{x}^{(n)}\right) + \hat{b}
\end{aligned}
$$

同理，偏置项 $\hat{b}$ 也可完全用核函数表示：

$$
\begin{aligned}
\hat{b}
&= \frac{1}{n_s} \sum_{\substack{i=1 \\ \hat{\alpha}^{(i)} > 0}}^{m} \left(1 - t^{(i)} \hat{\mathbf{w}}^T \phi(\mathbf{x}^{(i)})\right) \\
&= \frac{1}{n_s} \sum_{\substack{i=1 \\ \hat{\alpha}^{(i)} > 0}}^{m} \left(1 - t^{(i)} \left(\sum_{j=1}^{m} \hat{\alpha}^{(j)} t^{(j)} \phi(\mathbf{x}^{(j)})\right)^T \phi(\mathbf{x}^{(i)})\right) \\
&= \frac{1}{n_s} \sum_{\substack{i=1 \\ \hat{\alpha}^{(i)} > 0}}^{m} \left(1 - t^{(i)} \sum_{\substack{j=1 \\ \hat{\alpha}^{(j)} > 0}}^{m} \hat{\alpha}^{(j)} t^{(j)} K\!\left(\mathbf{x}^{(i)}, \mathbf{x}^{(j)}\right)\right)
\end{aligned}
$$

### 在线 SVM（Online SVMs）

在线 SVM 指支持**增量学习（Incremental Learning）**的 SVM 训练方式。对于线性 SVM 分类器，可直接通过梯度下降（如 `SGDClassifier`）最小化由原问题推导出的无约束代价函数：

$$
J(\mathbf{w}, b) = \frac{1}{2}\mathbf{w}^T \mathbf{w} + C \sum_{i=1}^{m} \max\!\left(0, \, 1 - t^{(i)}\!\left(\mathbf{w}^T \mathbf{x}^{(i)} + b\right)\right)
$$

其中第二项使用的损失函数即为**合页损失（Hinge Loss）**：

$$
\text{hinge}(t) = \max(0, \, 1 - t)
$$

当 $t \ge 1$ 时损失为 $0$（样本位于间隔外且分类正确）；当 $t < 1$ 时损失随违例程度线性增长。
