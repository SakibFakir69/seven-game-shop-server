import { Controller ,Get, Param, ParseIntPipe, Req, Res, UseGuards} from '@nestjs/common';
import { UsersService } from './users.service.js';
import type { Response ,Request} from 'express';



@Controller('users')

export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  getUser(@Res() res:Response ,@Req() req:Request){
    console.log(res.cookie)

    return this.usersService.getUser();

  }
  @Get("/:id")
  getSingleUser(@Param
    ('id', ParseIntPipe) id:number
  ){
    console.log(id)
    return [{user:"sakib",id:id}]

  }


}
