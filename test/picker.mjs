// 当作 QW_PICKER 用：代替系统选文件的框，等一会儿再“选好”
setTimeout(() => console.log(process.env.QW_PICKED ?? ''), Number(process.env.QW_PICK_MS ?? 1500));
