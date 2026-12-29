---
title: "Notes: Hands-on ML with Sklearn & TF — Chapter 1"
date: 2017-05-20
tags: ["ML", "Python", "Notes"]
description: "《Hands-on Machine Learning with Scikit-Learn and TensorFlow》第 1 章阅读笔记：机器学习定义、分类体系、主要挑战、训练验证与线性回归示例。"
---

> 本文同时发表在 [博客园 — Notes ： 《Hands-on ML with Sklearn & TF》 Chapter 1](https://www.cnblogs.com/yaoz/p/6858417.html)。

## 核心概念梳理

1. **What is Machine Learning**
   - A computer program is said to learn from experience *E* with respect to some task *T* and some performance measure *P*, if its performance on *T*, as measured by *P*, improves with experience *E*.
2. **What Problems to Solve**
   - Existing solutions require a lot of hand-tuning or long lists of rules;
   - Complex problems with no good traditional algorithmic solution;
   - Fluctuating environments;
   - Getting insights about complex problems and large amounts of data.
3. **Types of ML Systems**
   - Whether or not trained with human supervision: *supervised*, *unsupervised*, *semisupervised*, *reinforcement*;
   - Whether or not they can learn incrementally on the fly: *online* vs. *batch*;
   - Whether they work by comparing new data points to known data points, or by detecting patterns to build a predictive model: *instance-based* vs. *model-based*.
4. **(Un)supervised Learning**
   - **Supervised** (includes desired solutions called *labels*): classification, k-Nearest Neighbors, Linear Regression, Logistic Regression, SVM, Decision Trees, Random Forests, Neural Networks.
   - **Unsupervised** (without labels):
     - Clustering: k-Means, HCA, Expectation Maximization;
     - Visualization and dimensionality reduction: PCA, Kernel PCA, LLE, t-SNE;
     - Association rule learning: Apriori, Eclat.
   - **Semisupervised**: unsupervised → supervised.
   - **Reinforcement**: an agent observes the environment, selects and performs actions, and receives rewards in return.
5. **Batch vs. Online Learning**
   - **Batch** (offline): to learn new data, must train a new version from scratch on the full dataset;
   - **Online** (incremental learning): key challenge is bad incoming data.
6. **Instance-based vs. Model-based**
   - **Instance-based**: learns examples by heart, then generalizes to new cases using a similarity measure;
   - **Model-based**: studies the data, selects a model, trains it on training data, and applies it to make predictions on new cases.
7. **Main Challenges**
   - Insufficient quantity of training data;
   - Nonrepresentative training data;
   - Poor-quality data;
   - Irrelevant features (feature selection, feature extraction, creating new features by gathering new data);
   - Overfitting (regularization → hyperparameters);
   - Underfitting (more powerful model, better features, reducing constraints).
8. **Testing and Validating**
   - Typical split: 80% training, 20% testing;
   - **Validation**: train multiple models with various hyperparameters on the training set, then select the model and hyperparameters performing best on the validation set to estimate generalization error;
   - **Cross-validation**: split the training set into complementary subsets, training each model against a different combination and validating against the remaining part.

## Example 1-1：线性回归示例

```python
import matplotlib
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import sklearn.linear_model

# Load the data
oecd_bli = pd.read_csv("datasets/lifesat/oecd_bli_2015.csv", thousands=',')
gdp_per_capita = pd.read_csv(
    "datasets/lifesat/gdp_per_capita.csv",
    thousands=',',
    delimiter='\t',
    encoding='latin1',
    na_values='n/a',
)


# Prepare the data
def prepare_country_stats(oecd_bli, gdp_per_capita):
    oecd_bli = oecd_bli[oecd_bli["INEQUALITY"] == "TOT"]
    oecd_bli = oecd_bli.pivot(index="Country", columns="Indicator", values="Value")
    gdp_per_capita.rename(columns={"2015": "GDP per capita"}, inplace=True)
    gdp_per_capita.set_index("Country", inplace=True)
    full_country_stats = pd.merge(
        left=oecd_bli, right=gdp_per_capita, left_index=True, right_index=True
    )
    return full_country_stats[["GDP per capita", 'Life satisfaction']]


country_stats = prepare_country_stats(oecd_bli, gdp_per_capita)
country_stats.to_csv('country_stats.csv', encoding='utf-8')
X = np.c_[country_stats["GDP per capita"]]
Y = np.c_[country_stats["Life satisfaction"]]

# Visualize the data
country_stats.plot(kind='scatter', x='GDP per capita', y='Life satisfaction')

# Select and train a linear model
lin_reg_model = sklearn.linear_model.LinearRegression()
lin_reg_model.fit(X, Y)

# Plot regression line
t0, t1 = lin_reg_model.intercept_[0], lin_reg_model.coef_[0][0]
X_line = np.linspace(0, 110000, 1000)
plt.plot(X_line, t0 + t1 * X_line, "k")
plt.show()

# Make a prediction for Cyprus
X_new = [[22587]]
print(lin_reg_model.predict(X_new))
```

![GDP per capita vs Life satisfaction 线性回归拟合结果](./01.png)
