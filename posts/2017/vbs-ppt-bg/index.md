---
title: "[预打印] 使用 VBS 给 PPT（包括公式）去背景"
date: 2017-05-24
tags: ["Tools", "Windows"]
description: "使用 PowerPoint VBA 宏脚本批量将幻灯片背景置白、文本框文字转为纯黑，并将嵌入式 Equation 公式对象转为黑白高对比度，便于打印课件。"
---

> 本文同时发表在 [博客园 — \[预打印\]使用vbs给PPT(包括公式)去背景](https://www.cnblogs.com/yaoz/p/6899354.html)。

在 PowerPoint 的 **视图 → 宏** 中新建名为 `ReColor` 的宏，粘贴以下代码并运行，即可将整份 PPT（含嵌入式公式）转为白底黑字，方便打印：

```vb
' 终极版
Sub ReColor()
    Dim sld As Slide
    Dim sh As Shape
    For Each sld In ActivePresentation.Slides
        For Each sh In sld.Shapes
            Call ReColorSH(sh)
        Next
    Next

    ActivePresentation.ExtraColors.Add RGB(Red:=255, Green:=255, Blue:=255)
    If ActivePresentation.HasTitleMaster Then
        With ActivePresentation.TitleMaster.Background
            .Fill.Visible = msoTrue
            .Fill.ForeColor.RGB = RGB(255, 255, 255)
            .Fill.Transparency = 0#
            .Fill.Solid
        End With
    End If
    With ActivePresentation.SlideMaster.Background
        .Fill.Visible = msoTrue
        .Fill.ForeColor.RGB = RGB(255, 255, 255)
        .Fill.Transparency = 0#
        .Fill.Solid
    End With
    With ActivePresentation.Slides.Range
        .FollowMasterBackground = msoTrue
        .DisplayMasterShapes = msoFalse
    End With
End Sub

Function ReColorSH(sh As Shape)
    Dim ssh As Shape
    If sh.Type = msoGroup Then ' 递归处理组合形状
        For Each ssh In sh.GroupItems
            Call ReColorSH(ssh)
        Next
    ' 改变公式中文字的颜色为黑色
    ElseIf sh.Type = msoEmbeddedOLEObject Then
        If Left(sh.OLEFormat.ProgID, 8) = "Equation" Then
            sh.PictureFormat.ColorType = msoPictureBlackAndWhite
            sh.PictureFormat.Brightness = 0
            sh.PictureFormat.Contrast = 1
            ' sh.Fill.Visible = msoFalse
        End If
    ' 改变文本框中文字的颜色
    ElseIf sh.HasTextFrame Then
        If sh.TextFrame.HasText Then
            Set trng = sh.TextFrame.TextRange
            For i = 1 To trng.Characters.Count
                ' 如仅替换白色字体，可取消下行注释
                ' If trng.Characters(i).Font.Color = vbWhite Then
                    trng.Characters(i).Font.Color = vbBlack
                ' End If
            Next
        End If
    End If
End Function
```
