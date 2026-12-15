# -*- coding: utf-8 -*-
"""
xlsx2roster.py — 把学生信息 xlsx 转成期末答题系统的名单导入包
用法：D:/ProgramData/miniconda3/python.exe tools/xlsx2roster.py
输出：D:/期末考试/roster-import.json  格式 {"mode":"merge","students":[{className,name,studentId}...]}

说明：
- className 保留 xlsx 原值（如「六年级1班」），服务端导入时会自动规范化为「六年级(1)班」。
- 学号保留原文（如 '01'），服务端唯一键按去前导零处理（01 与 1 同一人）。
- 可复用：更换名单时改 FILES 配置即可。
"""
import json
import os
import sys
from openpyxl import load_workbook

STUDENT_DIR = r"D:\期末考试\学生信息"
OUTPUT = r"D:\期末考试\roster-import.json"

# (文件名, sheet名, 列名映射 {源列名: 输出字段})
FILES = [
    ("6年级-1170.xlsx",      "学生查询导出_0", {"班级": "className", "姓名": "name", "学号": "studentId"}),
    ("7年级在读-1076.xlsx",  "班级姓名学号",   {"班级": "className", "姓名": "name", "学号": "studentId"}),
    ("8年级学生信息.xlsx",   "Sheet1",         {"学生班级名称": "className", "学生姓名": "name", "学生学号": "studentId"}),
]

# 各文件预期行数（校验用，None 跳过）
EXPECTED = {
    "6年级-1170.xlsx": 1170,
    "7年级在读-1076.xlsx": 1076,
    "8年级学生信息.xlsx": 1062,
}


def cell_str(v):
    """转字符串：数字学号去掉浮点尾巴，其他 strip；保留原文（含前导零）"""
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def convert():
    students = []
    total = 0
    for fname, sheet, colmap in FILES:
        path = os.path.join(STUDENT_DIR, fname)
        wb = load_workbook(path, read_only=True, data_only=True)
        try:
            ws = wb[sheet]
            rows = list(ws.iter_rows(values_only=True))
        finally:
            wb.close()
        if not rows:
            print(f"[错误] {fname} / {sheet} 无数据")
            sys.exit(1)
        header = [cell_str(c) for c in rows[0]]
        # 找到源列索引
        idx = {}
        for src, out in colmap.items():
            if src not in header:
                print(f"[错误] {fname} / {sheet} 表头缺列「{src}」，实际表头：{header}")
                sys.exit(1)
            idx[out] = header.index(src)
        count = 0
        for r in rows[1:]:
            cls = cell_str(r[idx["className"]])
            name = cell_str(r[idx["name"]])
            sid = cell_str(r[idx["studentId"]])
            if not (cls and name and sid):
                continue  # 跳过空行
            students.append({"className": cls, "name": name, "studentId": sid})
            count += 1
        expect = EXPECTED.get(fname)
        flag = ""
        if expect is not None and count != expect:
            flag = f"  ← 与预期 {expect} 不符！"
        print(f"[OK] {fname} / {sheet}: {count} 行{flag}")
        total += count

    expect_total = sum(v for v in EXPECTED.values() if v is not None)
    print(f"合计：{total} 人（预期 {expect_total}）")
    if expect_total and total != expect_total:
        print("[错误] 总数与预期不符，终止，不写出文件！")
        sys.exit(1)

    payload = {"mode": "merge", "students": students}
    with open(OUTPUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    size_kb = os.path.getsize(OUTPUT) / 1024
    print(f"[写出] {OUTPUT}（{size_kb:.1f} KB，UTF-8 无 BOM）")


if __name__ == "__main__":
    convert()
